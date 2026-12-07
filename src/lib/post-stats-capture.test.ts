import { test } from "node:test";
import assert from "node:assert/strict";
import { jobRunState, publishTargets } from "@/db/schema";
import { CAPTURE_JOB_NAME, isCaptureDue, runPostStatsCapture } from "./post-stats-capture";

const DAY_MS = 24 * 60 * 60 * 1000;

test("isCaptureDue is always due when it has never succeeded", () => {
  assert.equal(isCaptureDue(null, new Date("2026-12-01")), true);
});

test("isCaptureDue is not due before 30 days have passed", () => {
  const lastSucceededAt = new Date("2026-12-01T00:00:00Z");
  const now = new Date(lastSucceededAt.getTime() + 29 * DAY_MS);
  assert.equal(isCaptureDue(lastSucceededAt, now), false);
});

test("isCaptureDue is due once 30 days have passed", () => {
  const lastSucceededAt = new Date("2026-12-01T00:00:00Z");
  const now = new Date(lastSucceededAt.getTime() + 30 * DAY_MS);
  assert.equal(isCaptureDue(lastSucceededAt, now), true);
});

// A minimal fake db: just enough surface for runPostStatsCapture's own
// calls (the jobRunState gate read, loadCaptureDetails' join select,
// and recordRun's upsert) plus readSecret's db.execute — same
// "fake just enough of drizzle for this call path" approach as
// connection-refresh.test.ts's fakeDb.
function fakeDb(opts: {
  lastSucceededAt?: Date | null;
  details?: Record<string, { platform: "pinterest" | "linkedin"; externalPostId: string | null; accessTokenVaultId: string; externalAccountId: string }>;
}) {
  const recorded: { values: Record<string, unknown> }[] = [];
  const db = {
    select: (_cols?: unknown) => ({
      from: (table: unknown) => {
        if (table === jobRunState) {
          return {
            where: () => ({
              limit: async () => (opts.lastSucceededAt === undefined ? [] : [{ lastSucceededAt: opts.lastSucceededAt }]),
            }),
          };
        }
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
    execute: async () => [{ decrypted_secret: "fake-access-token" }],
  };
  return { db: db as never, recorded };
}

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

test("runPostStatsCapture skips without calling fetch when not due yet", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("fetch should not be called when the capture isn't due");
  });
  const now = new Date("2026-12-07T00:00:00Z");
  const { db } = fakeDb({ lastSucceededAt: new Date(now.getTime() - 5 * DAY_MS) });

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "not due yet");
  assert.equal(result.nextDueAt, new Date(now.getTime() + 25 * DAY_MS).toISOString());
});

test("runPostStatsCapture with force runs even though the 30-day gate hasn't elapsed", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) return jsonResponse(200, []);
    throw new Error(`Unexpected fetch call: ${url}`);
  });
  const { db } = fakeDb({ lastSucceededAt: new Date(now.getTime() - 1 * DAY_MS) });

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now, force: true });
  assert.equal(result.skipped, false);
});

test("runPostStatsCapture filters out posts younger than 14 days even though /pending already returned them", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  const youngPost = { publishTargetId: "young", platform: "pinterest", externalPostUrl: null, publishedAt: new Date(now.getTime() - 10 * DAY_MS).toISOString(), lastCapturedOn: null };
  const oldPost = { publishTargetId: "old", platform: "pinterest", externalPostUrl: null, publishedAt: new Date(now.getTime() - 20 * DAY_MS).toISOString(), lastCapturedOn: null };

  let postedBody: unknown = null;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) return jsonResponse(200, [youngPost, oldPost]);
    if (url.endsWith("/api/post-stats") && init?.method === "POST") {
      postedBody = JSON.parse(init.body as string);
      return jsonResponse(200, { inserted: 1, updated: 0, rejected: [] });
    }
    if (url.includes("api.pinterest.com") || url.includes("api-sandbox.pinterest.com")) {
      return jsonResponse(200, { all: { summary_metrics: { IMPRESSION: 100, SAVE: 5, PIN_CLICK: 2, OUTBOUND_CLICK: 1 } } });
    }
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db, recorded } = fakeDb({
    lastSucceededAt: null,
    details: { old: { platform: "pinterest", externalPostId: "pin-old", accessTokenVaultId: "vault-1", externalAccountId: "" } },
  });

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });
  assert.equal(result.attempted, 1, "only the 20-day-old post should count as attempted");
  assert.equal(result.captured, 1);
  assert.deepEqual(postedBody, [{ publish_target_id: "old", impressions: 100, saves: 5, clicks: 2, outbound_clicks: 1 }]);
  assert.equal(recorded.length, 1, "a successful run records job_run_state once");
  assert.equal((recorded[0]!.values as { jobName: string }).jobName, CAPTURE_JOB_NAME);
});

test("runPostStatsCapture keeps going after one post's platform call fails, and reports it as a failure", async (t) => {
  const now = new Date("2026-12-07T00:00:00Z");
  const old = (id: string, platform: string) => ({ publishTargetId: id, platform, externalPostUrl: null, publishedAt: new Date(now.getTime() - 20 * DAY_MS).toISOString(), lastCapturedOn: null });

  let postedBody: unknown = null;
  t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/api/post-stats/pending")) return jsonResponse(200, [old("fails", "pinterest"), old("ok", "pinterest")]);
    if (url.endsWith("/api/post-stats") && init?.method === "POST") {
      postedBody = JSON.parse(init.body as string);
      return jsonResponse(200, { inserted: 1, updated: 0, rejected: [] });
    }
    if (url.includes("/pins/pin-fail/")) return jsonResponse(403, { message: "Not authorized" });
    if (url.includes("/pins/pin-ok/")) return jsonResponse(200, { all: { summary_metrics: { IMPRESSION: 9 } } });
    throw new Error(`Unexpected fetch call: ${url}`);
  });

  const { db } = fakeDb({
    lastSucceededAt: null,
    details: {
      fails: { platform: "pinterest", externalPostId: "pin-fail", accessTokenVaultId: "v1", externalAccountId: "" },
      ok: { platform: "pinterest", externalPostId: "pin-ok", accessTokenVaultId: "v2", externalAccountId: "" },
    },
  });

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });
  assert.equal(result.attempted, 2);
  assert.equal(result.captured, 1, "the failing post is excluded from what gets posted; the other still succeeds");
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]!.publishTargetId, "fails");
  assert.match(result.failures[0]!.reason, /Not authorized/);
  assert.deepEqual(postedBody, [{ publish_target_id: "ok", impressions: 9, saves: null, clicks: null, outbound_clicks: null }]);
});

test("runPostStatsCapture records a run even when nothing was pending, without POSTing an empty body", async (t) => {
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
  const { db, recorded } = fakeDb({ lastSucceededAt: null });

  const result = await runPostStatsCapture(db, { appBaseUrl: "https://app.example", statsIngestToken: "tok", now });
  assert.equal(result.skipped, false);
  assert.equal(result.attempted, 0);
  assert.equal(postCalled, false, "no reason to POST an empty array");
  assert.equal(recorded.length, 1);
});
