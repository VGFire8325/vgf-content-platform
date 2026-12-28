import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { SchemaValidationError, callStructuredTool, extractionSchema, normalizeExtractionInput } from "./anthropic";

test("extractionSchema accepts a well-formed extraction", () => {
  const result = extractionSchema.safeParse({
    coreSubject: "How to choose a linear electric fireplace",
    audience: "Homeowners renovating a living room",
    searchIntent: "Comparing linear electric fireplace models before buying",
    keyTakeaways: ["Look for a realistic flame effect", "Check BTU output for room size"],
    supportedClaims: ["Most linear models require a dedicated 20A circuit"],
  });
  assert.equal(result.success, true);
});

test("extractionSchema rejects a response missing required fields", () => {
  const result = extractionSchema.safeParse({
    coreSubject: "How to choose a linear electric fireplace",
    audience: "Homeowners",
    // searchIntent missing
    keyTakeaways: ["..."],
    supportedClaims: [],
  });
  assert.equal(result.success, false);
});

test("extractionSchema rejects an empty keyTakeaways list", () => {
  const result = extractionSchema.safeParse({
    coreSubject: "x",
    audience: "x",
    searchIntent: "x",
    keyTakeaways: [],
    supportedClaims: [],
  });
  assert.equal(result.success, false);
});

test("normalizeExtractionInput coerces a newline-joined keyTakeaways string into an array", () => {
  const normalized = normalizeExtractionInput({
    coreSubject: "x",
    audience: "x",
    searchIntent: "x",
    keyTakeaways: "Look for a realistic flame effect\nCheck BTU output for room size",
    supportedClaims: [],
  });
  const result = extractionSchema.safeParse(normalized);
  assert.equal(result.success, true);
  if (result.success) {
    assert.deepEqual(result.data.keyTakeaways, ["Look for a realistic flame effect", "Check BTU output for room size"]);
  }
});

test("normalizeExtractionInput defaults a missing supportedClaims to an empty array", () => {
  const normalized = normalizeExtractionInput({
    coreSubject: "x",
    audience: "x",
    searchIntent: "x",
    keyTakeaways: ["x"],
    // supportedClaims omitted entirely
  });
  const result = extractionSchema.safeParse(normalized);
  assert.equal(result.success, true);
  if (result.success) {
    assert.deepEqual(result.data.supportedClaims, []);
  }
});

test("normalizeExtractionInput coerces a supportedClaims string into an array", () => {
  const normalized = normalizeExtractionInput({
    coreSubject: "x",
    audience: "x",
    searchIntent: "x",
    keyTakeaways: ["x"],
    supportedClaims: "Most linear models require a dedicated 20A circuit",
  });
  const result = extractionSchema.safeParse(normalized);
  assert.equal(result.success, true);
  if (result.success) {
    assert.deepEqual(result.data.supportedClaims, ["Most linear models require a dedicated 20A circuit"]);
  }
});

// callStructuredTool's corrective-retry/logging behavior (2026-12-05
// fix for LinkedIn generate_content jobs retrying 4 full paid API
// calls on a schema-validation failure). A minimal fake tool/schema
// stands in for the real per-platform ones in generation.ts — this is
// exercising callStructuredTool itself, not any specific caller.

const FAKE_TOOL: Anthropic.Tool = {
  name: "record_posts_test",
  description: "test tool",
  input_schema: { type: "object", properties: { posts: { type: "array" } }, required: ["posts"] },
};
const FAKE_SCHEMA = z.object({ posts: z.array(z.string()).min(1) });

interface FakeCreateCall {
  messages: { role: string; content: unknown }[];
}

function toolUseResponse(input: unknown) {
  return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: FAKE_TOOL.name, input }] };
}

function textOnlyResponse(text: string) {
  return { content: [{ type: "text", text }] };
}

function fakeClient(responses: unknown[]): { client: Anthropic; calls: FakeCreateCall[] } {
  const calls: FakeCreateCall[] = [];
  let i = 0;
  const client = {
    messages: {
      create: async (params: FakeCreateCall) => {
        calls.push(params);
        const response = responses[i];
        i += 1;
        return response;
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

test("callStructuredTool returns parsed data on the first successful call, making exactly one API call", async () => {
  const { client, calls } = fakeClient([toolUseResponse({ posts: ["a"] })]);
  const result = await callStructuredTool(client, { system: "sys", userContent: "user", tool: FAKE_TOOL, schema: FAKE_SCHEMA });
  assert.deepEqual(result, { posts: ["a"] });
  assert.equal(calls.length, 1);
});

test("a normalizeInput repair that succeeds needs no extra API call", async () => {
  const { client, calls } = fakeClient([toolUseResponse({ posts: "a" })]);
  const result = await callStructuredTool(client, {
    system: "sys",
    userContent: "user",
    tool: FAKE_TOOL,
    schema: FAKE_SCHEMA,
    normalizeInput: (input) => {
      const obj = input as { posts: unknown };
      return typeof obj.posts === "string" ? { posts: [obj.posts] } : obj;
    },
  });
  assert.deepEqual(result, { posts: ["a"] });
  assert.equal(calls.length, 1, "a successful local repair must not cost a second API call");
});

test("callStructuredTool makes one corrective retry on a schema-validation failure, and succeeds if the retry passes", async () => {
  const { client, calls } = fakeClient([
    toolUseResponse({ posts: "not an array" }),
    toolUseResponse({ posts: ["a", "b"] }),
  ]);
  const result = await callStructuredTool(client, { system: "sys", userContent: "user", tool: FAKE_TOOL, schema: FAKE_SCHEMA });
  assert.deepEqual(result, { posts: ["a", "b"] });
  assert.equal(calls.length, 2);

  const secondCallMessages = calls[1]!.messages;
  assert.equal(secondCallMessages.length, 3, "original user turn + the model's bad tool call + the corrective message");
  assert.equal(secondCallMessages[0]!.role, "user");
  assert.equal(secondCallMessages[1]!.role, "assistant");
  assert.equal(secondCallMessages[2]!.role, "user");
  const correction = secondCallMessages[2]!.content as Anthropic.ToolResultBlockParam[];
  assert.equal(correction.length, 1);
  assert.equal(correction[0]!.type, "tool_result");
  assert.equal(correction[0]!.tool_use_id, "t1", "must answer the model's own tool call, or the API rejects the retry");
  assert.equal(correction[0]!.is_error, true);
  assert.match(correction[0]!.content as string, /failed validation/);
});

test("the corrective retry answers every tool call in the refused turn", async () => {
  const twoCalls = {
    content: [
      { type: "tool_use", id: "t1", name: FAKE_TOOL.name, input: {} },
      { type: "tool_use", id: "t2", name: FAKE_TOOL.name, input: {} },
    ],
  };
  const { client, calls } = fakeClient([twoCalls, toolUseResponse({ posts: ["a"] })]);
  await callStructuredTool(client, { system: "sys", userContent: "user", tool: FAKE_TOOL, schema: FAKE_SCHEMA });
  const correction = calls[1]!.messages[2]!.content as Anthropic.ToolResultBlockParam[];
  assert.deepEqual(correction.map((r) => r.tool_use_id), ["t1", "t2"]);
});

test("callStructuredTool throws SchemaValidationError after the corrective retry also fails, never making a 3rd call", async () => {
  const { client, calls } = fakeClient([toolUseResponse({ posts: "still not an array" }), toolUseResponse({ posts: "still not an array" })]);
  await assert.rejects(
    () => callStructuredTool(client, { system: "sys", userContent: "user", tool: FAKE_TOOL, schema: FAKE_SCHEMA }),
    SchemaValidationError,
  );
  assert.equal(calls.length, 2, "exactly one initial call plus one corrective retry — never the job queue's full 4 attempts");
});

test("callStructuredTool throws immediately, with no corrective retry, when the model returns no tool call at all", async () => {
  const { client, calls } = fakeClient([textOnlyResponse("I decided not to call the tool.")]);
  await assert.rejects(
    () => callStructuredTool(client, { system: "sys", userContent: "user", tool: FAKE_TOOL, schema: FAKE_SCHEMA }),
    /did not return/,
  );
  assert.equal(calls.length, 1, "a missing tool_use block is not a schema-validation failure, so no corrective retry applies");
});

test("callStructuredTool logs the raw (truncated) model input on a validation failure, never the API key or prompts", async (t) => {
  const logs: string[] = [];
  t.mock.method(console, "error", (msg: string) => {
    logs.push(msg);
  });

  const { client } = fakeClient([toolUseResponse({ posts: "bad" }), toolUseResponse({ posts: ["ok"] })]);
  await callStructuredTool(client, { system: "super-secret system prompt", userContent: "user", tool: FAKE_TOOL, schema: FAKE_SCHEMA });

  assert.equal(logs.length, 1);
  const parsed = JSON.parse(logs[0]!);
  assert.equal(parsed.event, "structured_tool_validation_failed");
  assert.equal(parsed.tool, "record_posts_test");
  assert.equal(parsed.attempt, 0);
  assert.equal(parsed.stopReason, "tool_use");
  assert.equal(parsed.rawInput, JSON.stringify({ posts: "bad" }));
  assert.ok(!logs[0]!.includes("super-secret system prompt"));
});
