import { test } from "node:test";
import assert from "node:assert/strict";
import { jobRunState, publishTargets } from "@/db/schema";
import { CAPTURE_JOB_NAME, runPostStatsCapture } from "./post-stats-capture";

// A minimal fake db: just enough surface for runPostStatsCapture's own
// calls (loadCaptureDetails' join select and recordRun's upsert) plus
// readSecret's db.execute — same "fake just enough of drizzle for this
// call path" approach as connection-refresh.test.ts's fakeDb. There's
// no job_run_state *read* anymore (no run-level gate to check), so the
// fake only needs to answer the publishTargets join and the insert.
function fakeDb(opts: {
  details?: Record<string, { platform: "pinterest" | "linkedin"; externalPostId: string | null; accessTokenVaultId: string; externalAccountId: string }>;
}) {
  const recorded: { values: Record<string, unknown> }[] = [];
  const updates: { values: Record<string, unknown> }[] = [];
  const db = {
    select: (_cols?: unknown) => ({
      from: (table: unknown) => {
        if (table === publishTargets) {
          return {
            innerJoin: () => ({
              innerJoin: () => ({
                where: async () =>
                  Object.entries(opts.details ?? {}).map(([publishTargetId, d]) => ({
                    publishTargetId,
                    platform: d.platform,
                    externalPostId: d.externalPostId,
                    accessTokenVaultId: d.accessTokenVaultId,
                    externalAccountId: d.externalAccountId,
                  })),
              }),
            }),
          };
        }
        throw new Error("fakeDb: unexpected select().from() target in this test");
      },
    }),
    insert: (_table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        onConflictDoUpdate: async () => {
          recorded.push({ values });
          return [];
        },
      }),
    }),
    // markStatsUnavailable's db.update(publishTargets).set(...).where(...).
    update: (_table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          updates.push({ values });
          return [];
        },
      }),
    }),
    execute: async () => [{ decrypted_secret: "fake-access-token" }],
  };
  return { db: db as never, recorded, updates };
}

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function pendingRow(publishTargetId: string, platform: string, publishedAt: string, milestone: "day_7" | "day_30") {
  return { publishTargetId, platform, externalPostUrl: null, publishedAt, milestone };
}

test("runPostStatsCapture records a run even when nothing is pending, without POSTing an empty body", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  let postCalled = false;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) return jsonResponse(200, []);
    if (url.endsWith("/api/post-stats") && init?.method === "POST") {
      postCalled = true;
      return jsonResponse(200, { inserted: 0, updated: 0, rejected: [] });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });
  const { db, recorded } = fakeDb({});

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });
  assert.equal(result.attempted, 0);
  assert.equal(result.milestonesCaptured, 0);
  assert.equal(postCalled, false, "no reason to POST an empty array");
  assert.equal(recorded.length, 1, "job_run_state is still written, for logging only");
  assert.equal((recorded[0]!.values as { jobName: string }).jobName, CAPTURE_JOB_NAME);
});

test("runPostStatsCapture makes exactly one platform call and posts one row for a post with only day_7 outstanding", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  let pinterestCalls = 0;
  let postedBody: unknown = null;

  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) {
      return jsonResponse(200, [pendingRow("p1", "pinterest", "2026-11-30T00:00:00Z", "day_7")]);
    }
    if (url.includes("/pins/pin-1/analytics")) {
      pinterestCalls += 1;
      return jsonResponse(200, { all: { summary_metrics: { IMPRESSION: 100, SAVE: 5, PIN_CLICK: 2, OUTBOUND_CLICK: 1 } } });
    }
    if (url.endsWith("/api/post-stats") && init?.method === "POST") {
      postedBody = JSON.parse(init.body as string);
      return jsonResponse(200, { inserted: 1, updated: 0, rejected: [] });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db } = fakeDb({ details: { p1: { platform: "pinterest", externalPostId: "pin-1", accessTokenVaultId: "v1", externalAccountId: "" } } });
  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });

  assert.equal(pinterestCalls, 1);
  assert.equal(result.attempted, 1);
  assert.equal(result.milestonesCaptured, 1);
  assert.deepEqual(postedBody, [{ publish_target_id: "p1", milestone: "day_7", age_days: 7, impressions: 100, saves: 5, clicks: 2, outbound_clicks: 1 }]);
});

test("runPostStatsCapture catches up a post with both day_7 and day_30 outstanding using a single platform call", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  let pinterestCalls = 0;
  let postedBody: { milestone: string; age_days: number }[] = [];

  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) {
      // Both milestones outstanding for the same post — several missed cron days.
      return jsonResponse(200, [
        pendingRow("p1", "pinterest", "2026-10-01T00:00:00Z", "day_7"),
        pendingRow("p1", "pinterest", "2026-10-01T00:00:00Z", "day_30"),
      ]);
    }
    if (url.includes("/pins/pin-1/analytics")) {
      pinterestCalls += 1;
      return jsonResponse(200, { all: { summary_metrics: { IMPRESSION: 900 } } });
    }
    if (url.endsWith("/api/post-stats") && init?.method === "POST") {
      postedBody = JSON.parse(init.body as string);
      return jsonResponse(200, { inserted: 2, updated: 0, rejected: [] });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db } = fakeDb({ details: { p1: { platform: "pinterest", externalPostId: "pin-1", accessTokenVaultId: "v1", externalAccountId: "" } } });
  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });

  assert.equal(pinterestCalls, 1, "one post, one platform call, regardless of how many milestones are outstanding");
  assert.equal(result.attempted, 1, "attempted counts distinct posts, not post*milestone pairs");
  assert.equal(result.milestonesCaptured, 2);
  assert.deepEqual(
    postedBody.map((r) => r.milestone).sort(),
    ["day_30", "day_7"],
  );
  assert.ok(postedBody.every((r) => r.age_days === 67), "both rows share the same real age at capture time");
});

test("runPostStatsCapture keeps going after one post's platform call fails, and reports/logs it exactly once even with two milestones outstanding", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  const errorLogs: unknown[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    errorLogs.push(args);
  });

  let postedBody: unknown = null;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) {
      return jsonResponse(200, [
        pendingRow("fails", "pinterest", "2026-09-01T00:00:00Z", "day_7"),
        pendingRow("fails", "pinterest", "2026-09-01T00:00:00Z", "day_30"),
        pendingRow("ok", "pinterest", "2026-11-30T00:00:00Z", "day_7"),
      ]);
    }
    if (url.includes("/pins/pin-fail/analytics")) return jsonResponse(403, { message: "Not authorized" });
    if (url.includes("/pins/pin-ok/analytics")) return jsonResponse(200, { all: { summary_metrics: { IMPRESSION: 9 } } });
    if (url.endsWith("/api/post-stats") && init?.method === "POST") {
      postedBody = JSON.parse(init.body as string);
      return jsonResponse(200, { inserted: 1, updated: 0, rejected: [] });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db } = fakeDb({
    details: {
      fails: { platform: "pinterest", externalPostId: "pin-fail", accessTokenVaultId: "v1", externalAccountId: "" },
      ok: { platform: "pinterest", externalPostId: "pin-ok", accessTokenVaultId: "v2", externalAccountId: "" },
    },
  });

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });

  assert.equal(result.attempted, 2);
  assert.equal(result.milestonesCaptured, 1, "the failing post contributes zero rows despite having two outstanding milestones");
  assert.equal(result.failures.length, 1, "one failure group for the post, not one per outstanding milestone");
  assert.equal(result.failures[0]!.count, 1);
  assert.deepEqual(result.failures[0]!.samplePublishTargetIds, ["fails"]);
  assert.match(result.failures[0]!.reason, /Not authorized/);
  assert.equal(errorLogs.length, 1, "exactly one log line for the failing post in this run");
  assert.deepEqual(postedBody, [{ publish_target_id: "ok", milestone: "day_7", age_days: 7, impressions: 9, saves: null, clicks: null, outbound_clicks: null }]);
});

// Regression coverage for the 2026-12-07 incident: 82 LinkedIn posts
// all failed the same way in one run, and job_run_state.last_summary
// ended up an 80+-line wall of near-identical entries. Failures must
// collapse into one group per distinct reason, with a bounded sample
// of ids and one example's errorDetails, not one entry per post.
test("runPostStatsCapture collapses many posts failing the same way into one group with a count, a bounded id sample, and one errorDetails example", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  const errorLogs: unknown[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    errorLogs.push(args);
  });

  const FAILING_COUNT = 7; // exceeds the 5-id sample cap
  const pending = Array.from({ length: FAILING_COUNT }, (_, i) => pendingRow(`li-${i}`, "linkedin", "2026-11-01T00:00:00Z", "day_7"));
  const details: Record<string, { platform: "linkedin"; externalPostId: string; accessTokenVaultId: string; externalAccountId: string }> = {};
  for (let i = 0; i < FAILING_COUNT; i++) {
    details[`li-${i}`] = { platform: "linkedin", externalPostId: `urn:li:share:${i}`, accessTokenVaultId: `v${i}`, externalAccountId: "urn:li:organization:9" };
  }

  const linkedInErrorBody = {
    message: "Invalid param. Please see errorDetails for more information.",
    errorDetails: { inputErrors: [{ input: { inputPath: { fieldPath: "shares[0]" } }, code: "QUERY_PARAM_NOT_ALLOWED" }] },
  };

  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) return jsonResponse(200, pending);
    if (url.includes("/organizationalEntityShareStatistics")) return jsonResponse(400, linkedInErrorBody);
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db } = fakeDb({ details });
  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });

  assert.equal(result.attempted, FAILING_COUNT);
  assert.equal(result.milestonesCaptured, 0);
  assert.equal(result.failures.length, 1, "every post failed the same way, so there's exactly one group");
  assert.equal(result.failures[0]!.count, FAILING_COUNT);
  assert.equal(result.failures[0]!.samplePublishTargetIds.length, 5, "the id sample is capped, not one per failing post");
  assert.deepEqual(result.failures[0]!.sampleErrorDetails, linkedInErrorBody.errorDetails);
  assert.equal(errorLogs.length, 1, "one compact log line for the whole group, not one per post");
  assert.equal(result.skipped.length, 0, "a generic 400 (a real request bug) must keep retrying, never get marked permanent");
});

// Regression coverage for the 2026-12-10 incident: 6 old LinkedIn
// shares that no longer exist retried forever because nothing ever
// marked them done, and each one's unique share URN in the error
// message kept groupFailures from merging them.
test("runPostStatsCapture marks a post permanently unmeasurable on LinkedInShareNotFoundError, excludes it from failures, and normalizes the URN out of the reason", async (t) => {
  const now = new Date("2026-12-10T05:43:27Z");
  const errorLogs: unknown[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    errorLogs.push(args);
  });

  const shareGoneBody = (shareUrn: string) => ({
    message: `Unable to get activityIds from any of the given shares. Either the shares/ugcPosts do not have corresponding activities or the organizational entity did not post them. request contained organizationalEntity: urn:li:organization:74542310, shareUrns: [${shareUrn}] , ugcPostUrns: []`,
    status: 400,
  });

  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) {
      return jsonResponse(200, [pendingRow("gone1", "linkedin", "2026-08-31T00:00:00Z", "day_30"), pendingRow("gone2", "linkedin", "2026-10-20T00:00:00Z", "day_30")]);
    }
    if (url.includes("/organizationalEntityShareStatistics")) {
      // searchParams.get() already percent-decodes the value, so this is
      // the literal "List(urn:li:share:...)" LinkedIn's own request
      // echoes back in its error message — no further decoding needed.
      const requested = new URL(url).searchParams.get("shares") ?? "";
      const shareUrn = /List\(([^)]+)\)/.exec(requested)?.[1] ?? "";
      return jsonResponse(400, shareGoneBody(shareUrn));
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db, updates } = fakeDb({
    details: {
      gone1: { platform: "linkedin", externalPostId: "urn:li:share:7500334108640706561", accessTokenVaultId: "v1", externalAccountId: "urn:li:organization:74542310" },
      gone2: { platform: "linkedin", externalPostId: "urn:li:share:7500442385580007424", accessTokenVaultId: "v2", externalAccountId: "urn:li:organization:74542310" },
    },
  });

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });

  assert.equal(result.milestonesCaptured, 0);
  assert.equal(result.failures.length, 0, "a permanently-gone share must not show up as a retrying failure");
  assert.equal(result.skipped.length, 1, "both posts fail the same normalized way, so they collapse into one skipped group");
  assert.equal(result.skipped[0]!.count, 2);
  assert.deepEqual(result.skipped[0]!.samplePublishTargetIds.sort(), ["gone1", "gone2"]);
  assert.ok(!result.skipped[0]!.reason.includes("urn:li:share:"), "the per-post share URN must be stripped before grouping");
  assert.ok(!result.skipped[0]!.reason.includes("urn:li:organization:"), "the organization URN is stripped too");

  assert.equal(updates.length, 2, "both posts get marked statsUnavailableAt, one DB update each");
  for (const u of updates) {
    assert.ok(u.values.statsUnavailableAt instanceof Date);
    assert.ok(!(u.values.statsUnavailableReason as string).includes("urn:li:"), "the stored reason is also normalized");
  }

  assert.equal(errorLogs.length, 1, "one compact log line for the whole skipped group, not one per post");
});

test("runPostStatsCapture does not mark a post permanently unmeasurable on a 403 or 5xx — those keep retrying", async (t) => {
  const now = new Date("2026-12-10T05:43:27Z");
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) {
      return jsonResponse(200, [pendingRow("auth-fail", "linkedin", "2026-08-31T00:00:00Z", "day_30"), pendingRow("server-fail", "linkedin", "2026-08-31T00:00:00Z", "day_30")]);
    }
    if (url.includes("7500000000000000001")) return jsonResponse(403, { message: "Not enough permissions" });
    if (url.includes("7500000000000000002")) return jsonResponse(503, { message: "Service unavailable" });
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db, updates } = fakeDb({
    details: {
      "auth-fail": { platform: "linkedin", externalPostId: "urn:li:share:7500000000000000001", accessTokenVaultId: "v1", externalAccountId: "urn:li:organization:1" },
      "server-fail": { platform: "linkedin", externalPostId: "urn:li:share:7500000000000000002", accessTokenVaultId: "v2", externalAccountId: "urn:li:organization:1" },
    },
  });

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });

  assert.equal(result.skipped.length, 0, "neither a 403 nor a 5xx is a permanent failure");
  assert.equal(updates.length, 0, "neither post gets marked statsUnavailableAt");
  assert.equal(result.failures.reduce((n, g) => n + g.count, 0), 2, "both stay in failures, to be retried tomorrow");
});

test("runPostStatsCapture dispatches to LinkedIn's share-statistics call for a linkedin post", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  let requestedUrl = "";
  let postedBody: unknown = null;

  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) {
      return jsonResponse(200, [pendingRow("li1", "linkedin", "2026-11-30T00:00:00Z", "day_7")]);
    }
    if (url.includes("/organizationalEntityShareStatistics")) {
      requestedUrl = url;
      return jsonResponse(200, { elements: [{ totalShareStatistics: { impressionCount: 50, clickCount: 3, likeCount: 2, commentCount: 1, shareCount: 0 } }] });
    }
    if (url.endsWith("/api/post-stats") && init?.method === "POST") {
      postedBody = JSON.parse(init.body as string);
      return jsonResponse(200, { inserted: 1, updated: 0, rejected: [] });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db } = fakeDb({ details: { li1: { platform: "linkedin", externalPostId: "urn:li:share:1", accessTokenVaultId: "v1", externalAccountId: "urn:li:organization:9" } } });
  await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });

  assert.ok(requestedUrl.includes("urn%3Ali%3Aorganization%3A9") || requestedUrl.includes("urn:li:organization:9"));
  assert.deepEqual(postedBody, [{ publish_target_id: "li1", milestone: "day_7", age_days: 7, impressions: 50, clicks: 3, reactions: 2, comments: 1, reposts: 0 }]);
});
