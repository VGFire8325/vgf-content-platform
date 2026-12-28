import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

export const MODEL = "claude-sonnet-5";

export const BRAND_CORE = `Very Good Fireplaces is an electric fireplace ecommerce business. Brand
rule for all content: teach first, sell second — answer real questions
homeowners, builders, contractors, and designers actually have. No
engagement bait, no "here's a fireplace, check it out" posts, no
unsupported technical claims. Ground every claim in the material
provided below; never assert a claim that isn't explicitly listed as
supported.`;

export function createAnthropicClient(apiKey: string) {
  return new Anthropic({ apiKey });
}

// Thrown when the model's tool call still fails schema validation after
// the cheap local repair (normalizeInput) and one corrective retry —
// see callStructuredTool below. A distinct class so a caller (the job
// dispatcher) can tell "this will keep failing the same way" apart from
// a transient API error and stop retrying instead of burning the job's
// full retry budget in paid API calls on the same dead end.
export class SchemaValidationError extends Error {}

const RAW_INPUT_LOG_LIMIT = 2000;

function truncateForLog(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > RAW_INPUT_LOG_LIMIT ? `${text.slice(0, RAW_INPUT_LOG_LIMIT)}…(truncated)` : text;
}

// Never includes the API key, request headers, or anything from
// `options.system`/`options.userContent` beyond what's already in the
// model's own (truncated) tool input — nothing here is a secret.
// stopReason tells a cut-off answer ("max_tokens", which leaves an empty
// or partial input) apart from one the model simply got wrong.
function logValidationFailure(
  toolName: string,
  rawInput: unknown,
  error: z.ZodError,
  attempt: number,
  stopReason: string | null,
): void {
  console.error(
    JSON.stringify({
      event: "structured_tool_validation_failed",
      tool: toolName,
      attempt,
      stopReason,
      issues: error.issues,
      rawInput: truncateForLog(rawInput),
    }),
  );
}

function summarizeZodError(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
}

// Forces a single tool call and validates its input against `schema`,
// shared by extraction, generation, and grounding — all of which need
// "call this exact tool, then trust nothing until it's parsed."
// normalizeInput runs before validation, for callers that need to
// tolerate a specific known shape of model non-compliance rather than
// reject it outright — see normalizeExtractionInput/
// normalizeGeneratedPostsInput for examples.
//
// On a schema-validation failure (not a model/API error — those still
// propagate immediately, unaffected, for the caller's normal retry
// policy to handle), this makes at most one corrective retry: a second
// API call with the original exchange plus a message describing
// exactly what failed, asking the model to call the tool again
// correctly. This exists because a job-level retry loop re-running the
// whole job from scratch on a schema failure burns a full paid API call
// per attempt (observed: LinkedIn generate_content jobs retrying 4
// times, 4 calls, for a `posts` field the model returned as a string
// instead of an array) — one in-context correction is far cheaper and
// usually enough; if it still fails, SchemaValidationError lets the
// caller stop immediately instead of exhausting the job's full retry
// budget the same way.
export async function callStructuredTool<T>(
  client: Anthropic,
  options: {
    system: string;
    userContent: string;
    tool: Anthropic.Tool;
    schema: z.ZodType<T>;
    maxTokens?: number;
    normalizeInput?: (input: unknown) => unknown;
  },
): Promise<T> {
  return attemptStructuredTool(client, options, [{ role: "user", content: options.userContent }], 0);
}

async function attemptStructuredTool<T>(
  client: Anthropic,
  options: {
    system: string;
    tool: Anthropic.Tool;
    schema: z.ZodType<T>;
    maxTokens?: number;
    normalizeInput?: (input: unknown) => unknown;
  },
  messages: Anthropic.MessageParam[],
  attempt: number,
): Promise<T> {
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: options.maxTokens ?? 2048,
    system: options.system,
    tools: [options.tool],
    tool_choice: { type: "tool", name: options.tool.name },
    messages,
  });

  const toolUse = response.content.find((block) => block.type === "tool_use");
  if (!toolUse || toolUse.type !== "tool_use") {
    throw new Error(`Model did not return a '${options.tool.name}' tool call`);
  }

  const input = options.normalizeInput ? options.normalizeInput(toolUse.input) : toolUse.input;
  const result = options.schema.safeParse(input);
  if (result.success) {
    return result.data;
  }

  logValidationFailure(options.tool.name, toolUse.input, result.error, attempt, response.stop_reason ?? null);

  const MAX_CORRECTIVE_RETRIES = 1;
  if (attempt >= MAX_CORRECTIVE_RETRIES) {
    throw new SchemaValidationError(
      `${options.tool.name}: model output failed schema validation after a corrective retry: ${summarizeZodError(result.error)}`,
    );
  }

  // The API requires every tool_use block in an assistant turn to be
  // answered by a tool_result in the very next user turn. Until
  // 2026-12-28 this went back as plain text, so the API refused every
  // corrective retry with a 400 and the post was never written (8 of 83
  // LinkedIn posts, Dec 5-27).
  const correction = `Your ${options.tool.name} call failed validation: ${summarizeZodError(result.error)}. Call ${options.tool.name} again, correcting this. Follow the schema's types exactly — for example, a field declared as an array must be an actual JSON array, never a string, never markdown, never a single object outside an array.`;
  const toolResults: Anthropic.ToolResultBlockParam[] = response.content.flatMap((block) =>
    block.type === "tool_use"
      ? [{ type: "tool_result" as const, tool_use_id: block.id, is_error: true, content: correction }]
      : [],
  );
  const correctiveMessages: Anthropic.MessageParam[] = [
    ...messages,
    { role: "assistant", content: response.content },
    { role: "user", content: toolResults },
  ];
  return attemptStructuredTool(client, options, correctiveMessages, attempt + 1);
}

export const extractionSchema = z.object({
  coreSubject: z.string().min(1),
  audience: z.string().min(1),
  searchIntent: z.string().min(1),
  keyTakeaways: z.array(z.string().min(1)).min(1),
  supportedClaims: z.array(z.string().min(1)),
});

// Despite the tool's input_schema declaring both fields as arrays, real
// tool-use output has come back with keyTakeaways as a single
// newline-joined string, and supportedClaims either as a string the
// same way or omitted entirely — observed against real article content
// in production, not a hypothetical. Coerce rather than reject: a
// string becomes one item per non-empty line, and a missing
// supportedClaims defaults to empty (downstream generation already
// treats "no supported claims" as the safe, valid case — the brand
// rule is to never assert an unsupported claim, so an empty list just
// means nothing gets asserted, not a crash).
function coerceToStringArray(val: unknown): unknown {
  if (typeof val === "string") {
    return val
      .split(/\r?\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return val;
}

export function normalizeExtractionInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const obj = input as Record<string, unknown>;
  return {
    ...obj,
    keyTakeaways: coerceToStringArray(obj.keyTakeaways),
    supportedClaims: coerceToStringArray(obj.supportedClaims ?? []),
  };
}

export type Extraction = z.infer<typeof extractionSchema>;

const EXTRACTION_SYSTEM_PROMPT = `${BRAND_CORE}

You are analyzing one article to prepare it for downstream content
generation. Extract, from this article only:
- coreSubject: the single main topic, one sentence.
- audience: who this article is actually written for (homeowner,
  contractor, designer, etc.) — be specific, not "everyone."
- searchIntent: what question or need brought someone to search for this.
- keyTakeaways: the strongest, most concrete points a reader leaves with.
- supportedClaims: factual/technical claims the article text actually
  makes and directly supports (specs, installation requirements,
  comparisons). Only include claims with clear textual support — this
  list is what later generation steps are allowed to assert; anything
  not listed here is ungrounded.`;

const RECORD_EXTRACTION_TOOL: Anthropic.Tool = {
  name: "record_extraction",
  description: "Records the structured extraction of the article.",
  input_schema: {
    type: "object",
    properties: {
      coreSubject: { type: "string" },
      audience: { type: "string" },
      searchIntent: { type: "string" },
      keyTakeaways: { type: "array", items: { type: "string" } },
      supportedClaims: { type: "array", items: { type: "string" } },
    },
    required: ["coreSubject", "audience", "searchIntent", "keyTakeaways", "supportedClaims"],
  },
};

export async function extractArticle(
  client: Anthropic,
  articleTitle: string,
  articleBodyHtml: string,
): Promise<Extraction> {
  return callStructuredTool(client, {
    system: EXTRACTION_SYSTEM_PROMPT,
    userContent: `Article title: ${articleTitle}\n\nArticle body (HTML):\n${articleBodyHtml}`,
    tool: RECORD_EXTRACTION_TOOL,
    normalizeInput: normalizeExtractionInput,
    schema: extractionSchema,
  });
}
