import { test } from "node:test";
import assert from "node:assert/strict";
import { getOrganizationShareStatistics } from "./linkedin";

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
  } as unknown as Response;
}

test("getOrganizationShareStatistics maps totalShareStatistics to the post_stats column names", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    jsonResponse(200, {
      elements: [{ totalShareStatistics: { impressionCount: 900, clickCount: 20, likeCount: 15, commentCount: 4, shareCount: 2 } }],
    }),
  );
  const stats = await getOrganizationShareStatistics("token", "urn:li:organization:1", "urn:li:share:1");
  assert.deepEqual(stats, { impressions: 900, clicks: 20, reactions: 15, comments: 4, reposts: 2 });
});

// Regression test for the 2026-12-07 production incident: every
// LinkedIn post-stats capture failed with LinkedIn rejecting
// "shares[0]" as QUERY_PARAM_NOT_ALLOWED — the old 1.0 bracket-index
// form doesn't exist under the 2.0 protocol this call declares via
// X-Restli-Protocol-Version. Confirmed live against LinkedIn's real
// API (not just docs) that shares=List(<urn>), with the parens/comma
// left unencoded, is what the server actually accepts.
test("getOrganizationShareStatistics queries the single share using Rest.li 2.0 List(...) syntax, not the 1.0 shares[0] form", async (t) => {
  let requestedUrl = "";
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    requestedUrl = input.toString();
    return jsonResponse(200, { elements: [{ totalShareStatistics: {} }] });
  });
  await getOrganizationShareStatistics("token", "urn:li:organization:42", "urn:li:share:99");

  assert.ok(requestedUrl.includes("shares=List(urn%3Ali%3Ashare%3A99)"), `expected an unencoded List(...) wrapper around the percent-encoded urn, got: ${requestedUrl}`);
  assert.ok(
    !requestedUrl.includes("shares%5B0%5D") && !requestedUrl.includes("shares[0]"),
    "must not regress to the Rest.li 1.0 bracket-index form that LinkedIn rejects",
  );
  assert.ok(!requestedUrl.includes("List%28") && !requestedUrl.includes("%29"), "the List(...) wrapper's parens must stay literal, not percent-encoded");

  const params = new URL(requestedUrl).searchParams;
  assert.equal(params.get("q"), "organizationalEntity");
  assert.equal(params.get("organizationalEntity"), "urn:li:organization:42");
  assert.equal(params.get("shares"), "List(urn:li:share:99)");
});

test("getOrganizationShareStatistics returns null for every metric when elements is empty", async (t) => {
  t.mock.method(globalThis, "fetch", async () => jsonResponse(200, { elements: [] }));
  const stats = await getOrganizationShareStatistics("token", "urn:li:organization:1", "urn:li:share:1");
  assert.deepEqual(stats, { impressions: null, clicks: null, reactions: null, comments: null, reposts: null });
});

test("getOrganizationShareStatistics returns null for a metric missing from totalShareStatistics rather than 0", async (t) => {
  t.mock.method(globalThis, "fetch", async () => jsonResponse(200, { elements: [{ totalShareStatistics: { impressionCount: 5 } }] }));
  const stats = await getOrganizationShareStatistics("token", "urn:li:organization:1", "urn:li:share:1");
  assert.deepEqual(stats, { impressions: 5, clicks: null, reactions: null, comments: null, reposts: null });
});

test("getOrganizationShareStatistics propagates a classified error on a non-2xx response", async (t) => {
  t.mock.method(globalThis, "fetch", async () => jsonResponse(403, { message: "ACCESS_DENIED" }));
  await assert.rejects(() => getOrganizationShareStatistics("token", "urn:li:organization:1", "urn:li:share:1"), /ACCESS_DENIED/);
});

// The exact body LinkedIn returned in production for the shares[0]
// bug (captured live, 2026-12-07) — the generic `message` says
// nothing useful on its own; errorDetails.inputErrors is where the
// real reason lives, and it must survive onto the thrown error so a
// caller can log it rather than just the generic message.
test("getOrganizationShareStatistics's thrown error carries the full errorDetails, not just the generic message", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    jsonResponse(400, {
      errorDetailType: "com.linkedin.common.error.BadRequest",
      message: "Invalid param. Please see errorDetails for more information.",
      errorDetails: { inputErrors: [{ input: { inputPath: { fieldPath: "shares[0]" } }, code: "QUERY_PARAM_NOT_ALLOWED" }] },
      status: 400,
    }),
  );
  try {
    await getOrganizationShareStatistics("token", "urn:li:organization:1", "urn:li:share:1");
    assert.fail("expected getOrganizationShareStatistics to reject");
  } catch (err) {
    assert.match((err as Error).message, /Invalid param/);
    assert.deepEqual((err as Error & { errorDetails?: unknown }).errorDetails, {
      inputErrors: [{ input: { inputPath: { fieldPath: "shares[0]" } }, code: "QUERY_PARAM_NOT_ALLOWED" }],
    });
  }
});
