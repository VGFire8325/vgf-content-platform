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

test("getOrganizationShareStatistics queries the single share via organizationalEntity + shares[0]", async (t) => {
  let requestedUrl = "";
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    requestedUrl = input.toString();
    return jsonResponse(200, { elements: [{ totalShareStatistics: {} }] });
  });
  await getOrganizationShareStatistics("token", "urn:li:organization:42", "urn:li:share:99");
  const params = new URL(requestedUrl).searchParams;
  assert.equal(params.get("q"), "organizationalEntity");
  assert.equal(params.get("organizationalEntity"), "urn:li:organization:42");
  assert.equal(params.get("shares[0]"), "urn:li:share:99");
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

test("getOrganizationShareStatistics propagates a classified error on a non-2xx response (e.g. the documented shares[] 403)", async (t) => {
  t.mock.method(globalThis, "fetch", async () => jsonResponse(403, { message: "ACCESS_DENIED" }));
  await assert.rejects(() => getOrganizationShareStatistics("token", "urn:li:organization:1", "urn:li:share:1"), /ACCESS_DENIED/);
});
