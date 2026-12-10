// Validation and auth checks run unconditionally (pure functions, no
// DB). The upsert/milestone-pending behavior needs a real Postgres and
// is gated behind POST_STATS_TEST_DATABASE_URL, same convention as
// src/lib/orders/orders-db.test.ts — see README "Results ingest" for
// how to run it.
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { isAuthorizedStatsIngestRequest, postStatIngestRowSchema } from "./post-stats";

test("postStatIngestRowSchema accepts a row identified by publish_target_id", () => {
  const result = postStatIngestRowSchema.safeParse({
    publish_target_id: "11111111-1111-1111-1111-111111111111",
    milestone: "day_7",
    age_days: 7,
    impressions: 500,
    saves: 12,
    clicks: 3,
  });
  assert.equal(result.success, true);
});

test("postStatIngestRowSchema accepts a row identified by external_post_url", () => {
  const result = postStatIngestRowSchema.safeParse({
    external_post_url: "https://www.pinterest.com/pin/123/",
    milestone: "day_30",
    age_days: 30,
    impressions: 100,
  });
  assert.equal(result.success, true);
});

test("postStatIngestRowSchema rejects a row with neither identifier", () => {
  const result = postStatIngestRowSchema.safeParse({ milestone: "day_7", age_days: 7, impressions: 100 });
  assert.equal(result.success, false);
});

test("postStatIngestRowSchema rejects a missing milestone", () => {
  const result = postStatIngestRowSchema.safeParse({
    publish_target_id: "11111111-1111-1111-1111-111111111111",
    age_days: 7,
    impressions: 100,
  });
  assert.equal(result.success, false);
});

test("postStatIngestRowSchema rejects a milestone outside day_7/day_30", () => {
  const result = postStatIngestRowSchema.safeParse({
    publish_target_id: "11111111-1111-1111-1111-111111111111",
    milestone: "day_14",
    age_days: 14,
    impressions: 100,
  });
  assert.equal(result.success, false);
});

test("postStatIngestRowSchema rejects a missing age_days", () => {
  const result = postStatIngestRowSchema.safeParse({
    publish_target_id: "11111111-1111-1111-1111-111111111111",
    milestone: "day_7",
    impressions: 100,
  });
  assert.equal(result.success, false);
});

test("postStatIngestRowSchema accepts age_days greater than the milestone (a late, caught-up capture)", () => {
  const result = postStatIngestRowSchema.safeParse({
    publish_target_id: "11111111-1111-1111-1111-111111111111",
    milestone: "day_7",
    age_days: 11,
    impressions: 100,
  });
  assert.equal(result.success, true);
});

test("postStatIngestRowSchema rejects a negative metric", () => {
  const result = postStatIngestRowSchema.safeParse({
    publish_target_id: "11111111-1111-1111-1111-111111111111",
    milestone: "day_7",
    age_days: 7,
    impressions: -5,
  });
  assert.equal(result.success, false);
});

test("postStatIngestRowSchema allows an explicit null for a metric the platform didn't report", () => {
  const result = postStatIngestRowSchema.safeParse({
    publish_target_id: "11111111-1111-1111-1111-111111111111",
    milestone: "day_7",
    age_days: 7,
    reactions: null,
    impressions: 40,
  });
  assert.equal(result.success, true);
});

test("postStatIngestRowSchema rejects a malformed captured_on", () => {
  const result = postStatIngestRowSchema.safeParse({
    publish_target_id: "11111111-1111-1111-1111-111111111111",
    milestone: "day_7",
    age_days: 7,
    captured_on: "11/04/2026",
  });
  assert.equal(result.success, false);
});

test("isAuthorizedStatsIngestRequest accepts the exact bearer token", () => {
  const request = new Request("http://localhost/api/post-stats", { headers: { authorization: "Bearer secret-token" } });
  assert.equal(isAuthorizedStatsIngestRequest(request, "secret-token"), true);
});

test("isAuthorizedStatsIngestRequest rejects a wrong token", () => {
  const request = new Request("http://localhost/api/post-stats", { headers: { authorization: "Bearer wrong" } });
  assert.equal(isAuthorizedStatsIngestRequest(request, "secret-token"), false);
});

test("isAuthorizedStatsIngestRequest rejects a missing Authorization header", () => {
  const request = new Request("http://localhost/api/post-stats");
  assert.equal(isAuthorizedStatsIngestRequest(request, "secret-token"), false);
});

test("isAuthorizedStatsIngestRequest rejects a non-Bearer scheme", () => {
  const request = new Request("http://localhost/api/post-stats", { headers: { authorization: "secret-token" } });
  assert.equal(isAuthorizedStatsIngestRequest(request, "secret-token"), false);
});

const TEST_DB = process.env.POST_STATS_TEST_DATABASE_URL;

describe("post-stats (database)", { skip: TEST_DB ? false : "set POST_STATS_TEST_DATABASE_URL to run" }, () => {
  let mod: {
    db: typeof import("@/db/client").db;
    schema: typeof import("@/db/schema");
    postStats: typeof import("./post-stats");
    sql: typeof import("drizzle-orm").sql;
    eq: typeof import("drizzle-orm").eq;
  };

  before(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const postgres = (await import("postgres")).default;
    const { drizzle } = await import("drizzle-orm/postgres-js");
    const { migrate } = await import("drizzle-orm/postgres-js/migrator");
    const migrationClient = postgres(TEST_DB!, { max: 1, onnotice: () => {} });
    await migrate(drizzle(migrationClient), { migrationsFolder: `${process.cwd()}/drizzle` });
    await migrationClient.end();

    const { db } = await import("@/db/client");
    const { sql, eq } = await import("drizzle-orm");
    mod = { db, schema: await import("@/db/schema"), postStats: await import("./post-stats"), sql, eq };
  });

  after(async () => {
    await (mod?.db as unknown as { $client?: { end: () => Promise<void> } })?.$client?.end();
  });

  let articleId: string;
  let pinterestConnectionId: string;
  let linkedinConnectionId: string;

  beforeEach(async () => {
    const { db, schema, sql } = mod;
    await db.execute(
      sql`truncate table post_stats, publish_targets, content_items, platform_connections, article_extractions, articles cascade`,
    );

    const [article] = await db
      .insert(schema.articles)
      .values({
        shopifyArticleId: "test-article-1",
        shopifyBlogId: "test-blog",
        title: "Test Article",
        handle: "test-article",
        bodyHtml: "<p>body</p>",
        contentHash: "hash-1",
        shopifyUpdatedAt: new Date("2026-01-01T00:00:00Z"),
      })
      .returning();
    articleId = article!.id;

    const [pinterestConnection] = await db
      .insert(schema.platformConnections)
      .values({
        platform: "pinterest",
        externalAccountId: "test-account",
        displayName: "Test Pinterest",
        accessTokenVaultId: "00000000-0000-0000-0000-000000000000",
      })
      .returning();
    pinterestConnectionId = pinterestConnection!.id;

    const [linkedinConnection] = await db
      .insert(schema.platformConnections)
      .values({
        platform: "linkedin",
        externalAccountId: "urn:li:organization:1",
        displayName: "Test LinkedIn Page",
        accessTokenVaultId: "00000000-0000-0000-0000-000000000000",
      })
      .returning();
    linkedinConnectionId = linkedinConnection!.id;
  });

  async function publishedTarget(opts: {
    platform: "pinterest" | "linkedin";
    publishedAt: Date;
    externalPostUrl?: string;
    externalPostId?: string;
  }) {
    const { db, schema } = mod;
    const connectionId = opts.platform === "pinterest" ? pinterestConnectionId : linkedinConnectionId;
    const contentType = opts.platform === "pinterest" ? "pinterest_pin" : "linkedin_post";
    const copyFields =
      opts.platform === "pinterest"
        ? { title: "t", description: "d", altText: "a", suggestedBoard: "b", imageConcept: "c" }
        : { postText: "p", angle: "a", cta: "c" };

    const [item] = await db
      .insert(schema.contentItems)
      .values({ articleId, platform: opts.platform, contentType, copyFields, status: "published" })
      .returning();

    const [target] = await db
      .insert(schema.publishTargets)
      .values({
        contentItemId: item!.id,
        platformConnectionId: connectionId,
        scheduledAt: opts.publishedAt,
        status: "published",
        publishedAt: opts.publishedAt,
        externalPostId: opts.externalPostId ?? "ext-1",
        externalPostUrl: opts.externalPostUrl ?? "https://example.com/post/1",
      })
      .returning();
    return target!;
  }

  test("listPendingPostStats excludes a post that hasn't reached day 7 yet", async () => {
    const { db, postStats } = mod;
    const now = new Date("2026-11-10T00:00:00Z");
    await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-11-05T00:00:00Z") }); // 5 days old

    const pending = await postStats.listPendingPostStats(db, { now });
    assert.deepEqual(pending, []);
  });

  test("listPendingPostStats includes a day_7-only candidate for a post that just reached 7 days with no captures", async () => {
    const { db, postStats } = mod;
    const now = new Date("2026-11-10T00:00:00Z");
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-11-03T00:00:00Z") }); // exactly 7 days old

    const pending = await postStats.listPendingPostStats(db, { now });
    assert.deepEqual(pending, [
      { publishTargetId: target.id, platform: "pinterest", externalPostUrl: "https://example.com/post/1", publishedAt: new Date("2026-11-03T00:00:00Z"), milestone: "day_7" },
    ]);
  });

  test("listPendingPostStats includes both day_7 and day_30 for a post older than 30 days that's never been captured", async () => {
    const { db, postStats } = mod;
    const now = new Date("2026-11-10T00:00:00Z");
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-09-01T00:00:00Z") }); // well past both

    const pending = await postStats.listPendingPostStats(db, { now });
    assert.deepEqual(
      pending.map((p) => p.milestone).sort(),
      ["day_30", "day_7"],
    );
    assert.ok(pending.every((p) => p.publishTargetId === target.id));
  });

  test("listPendingPostStats never includes day_30 before a post actually reaches 30 days, even once day_7 is captured", async () => {
    const { db, schema, postStats } = mod;
    const now = new Date("2026-11-10T00:00:00Z");
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-10-25T00:00:00Z") }); // 16 days old
    await db.insert(schema.postStats).values({
      publishTargetId: target.id,
      platform: "pinterest",
      externalPostId: target.externalPostId!,
      milestone: "day_7",
      ageDays: 7,
      capturedOn: "2026-11-01",
      impressions: 10,
    });

    const pending = await postStats.listPendingPostStats(db, { now });
    assert.deepEqual(pending, [], "day_7 is already captured and day_30 hasn't been reached yet");
  });

  test("listPendingPostStats includes day_30 once reached, even though day_7 was already captured", async () => {
    const { db, schema, postStats } = mod;
    const now = new Date("2026-11-10T00:00:00Z");
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-10-10T00:00:00Z") }); // 31 days old
    await db.insert(schema.postStats).values({
      publishTargetId: target.id,
      platform: "pinterest",
      externalPostId: target.externalPostId!,
      milestone: "day_7",
      ageDays: 7,
      capturedOn: "2026-10-17",
      impressions: 10,
    });

    const pending = await postStats.listPendingPostStats(db, { now });
    assert.deepEqual(
      pending.map((p) => ({ publishTargetId: p.publishTargetId, milestone: p.milestone })),
      [{ publishTargetId: target.id, milestone: "day_30" }],
    );
  });

  test("listPendingPostStats excludes a post with both milestones already captured", async () => {
    const { db, schema, postStats } = mod;
    const now = new Date("2026-11-10T00:00:00Z");
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-09-01T00:00:00Z") });
    await db.insert(schema.postStats).values([
      { publishTargetId: target.id, platform: "pinterest", externalPostId: target.externalPostId!, milestone: "day_7", ageDays: 7, capturedOn: "2026-09-08", impressions: 10 },
      { publishTargetId: target.id, platform: "pinterest", externalPostId: target.externalPostId!, milestone: "day_30", ageDays: 30, capturedOn: "2026-10-01", impressions: 20 },
    ]);

    const pending = await postStats.listPendingPostStats(db, { now });
    assert.deepEqual(pending, []);
  });

  // Regression coverage for the 2026-12-10 incident: a LinkedIn share
  // that's permanently gone must stop being retried entirely, not just
  // for the milestone that actually failed.
  test("listPendingPostStats excludes a post marked statsUnavailableAt, even for a milestone it hasn't reached yet", async () => {
    const { db, schema, eq, postStats } = mod;
    const now = new Date("2026-11-10T00:00:00Z");
    const target = await publishedTarget({ platform: "linkedin", publishedAt: new Date("2026-09-01T00:00:00Z") }); // past both day_7 and day_30
    await db
      .update(schema.publishTargets)
      .set({ statsUnavailableAt: new Date("2026-11-01T00:00:00Z"), statsUnavailableReason: "Unable to get activityIds from any of the given shares." })
      .where(eq(schema.publishTargets.id, target.id));

    const pending = await postStats.listPendingPostStats(db, { now });
    assert.deepEqual(pending, [], "marked permanently unmeasurable — neither milestone should be pending");
  });

  test("listPendingPostStats filters by platform", async () => {
    const { db, postStats } = mod;
    const now = new Date("2026-11-10T00:00:00Z");
    const pin = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-10-01T00:00:00Z") });
    await publishedTarget({ platform: "linkedin", publishedAt: new Date("2026-10-01T00:00:00Z") });

    const pending = await postStats.listPendingPostStats(db, { now, platform: "pinterest" });
    assert.ok(pending.every((p) => p.publishTargetId === pin.id));
    assert.ok(pending.length > 0);
  });

  test("ingestPostStats inserts a new row for a target identified by publish_target_id", async () => {
    const { db, schema, postStats, eq } = mod;
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-10-01T00:00:00Z") });

    const result = await postStats.ingestPostStats(db, [
      { publish_target_id: target.id, milestone: "day_7", age_days: 7, impressions: 500, saves: 20, clicks: 8, outbound_clicks: 3, captured_on: "2026-10-08" },
    ]);
    assert.deepEqual(result, { inserted: 1, updated: 0, rejected: [] });

    const [row] = await db.select().from(schema.postStats).where(eq(schema.postStats.publishTargetId, target.id));
    assert.equal(row!.impressions, 500);
    assert.equal(row!.outboundClicks, 3);
    assert.equal(row!.milestone, "day_7");
    assert.equal(row!.ageDays, 7);
    assert.equal(row!.capturedOn, "2026-10-08");
  });

  test("ingestPostStats resolves a target by external_post_url", async () => {
    const { db, postStats } = mod;
    const target = await publishedTarget({
      platform: "linkedin",
      publishedAt: new Date("2026-10-01T00:00:00Z"),
      externalPostUrl: "https://www.linkedin.com/feed/update/urn:li:share:999/",
    });

    const result = await postStats.ingestPostStats(db, [
      { external_post_url: "https://www.linkedin.com/feed/update/urn:li:share:999/", milestone: "day_7", age_days: 7, reactions: 10, comments: 2, reposts: 1 },
    ]);
    assert.deepEqual(result, { inserted: 1, updated: 0, rejected: [] });
    void target;
  });

  test("ingestPostStats upserts on (publish_target_id, milestone) — a re-run for the same milestone updates, not duplicates", async () => {
    const { db, schema, postStats, eq } = mod;
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-10-01T00:00:00Z") });

    const first = await postStats.ingestPostStats(db, [{ publish_target_id: target.id, milestone: "day_7", age_days: 7, impressions: 100 }]);
    assert.deepEqual(first, { inserted: 1, updated: 0, rejected: [] });

    const second = await postStats.ingestPostStats(db, [{ publish_target_id: target.id, milestone: "day_7", age_days: 9, impressions: 250 }]);
    assert.deepEqual(second, { inserted: 0, updated: 1, rejected: [] });

    const rows = await db.select().from(schema.postStats).where(eq(schema.postStats.publishTargetId, target.id));
    assert.equal(rows.length, 1, "no duplicate row for the same (publish_target_id, milestone)");
    assert.equal(rows[0]!.impressions, 250);
    assert.equal(rows[0]!.ageDays, 9, "a re-run updates ageDays too, not just the metrics");
  });

  test("ingestPostStats keeps day_7 and day_30 as separate rows for the same post", async () => {
    const { db, schema, postStats, eq } = mod;
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-10-01T00:00:00Z") });

    await postStats.ingestPostStats(db, [{ publish_target_id: target.id, milestone: "day_7", age_days: 7, impressions: 100 }]);
    await postStats.ingestPostStats(db, [{ publish_target_id: target.id, milestone: "day_30", age_days: 30, impressions: 400 }]);

    const rows = await db.select().from(schema.postStats).where(eq(schema.postStats.publishTargetId, target.id));
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.milestone).sort(), ["day_30", "day_7"]);
  });

  test("ingestPostStats rejects an unknown publish_target_id with a reason, without touching other rows in the batch", async () => {
    const { db, postStats } = mod;
    const target = await publishedTarget({ platform: "pinterest", publishedAt: new Date("2026-10-01T00:00:00Z") });

    const result = await postStats.ingestPostStats(db, [
      { publish_target_id: target.id, milestone: "day_7", age_days: 7, impressions: 100 },
      { publish_target_id: "99999999-9999-9999-9999-999999999999", milestone: "day_7", age_days: 7, impressions: 1 },
    ]);
    assert.equal(result.inserted, 1);
    assert.equal(result.rejected.length, 1);
    assert.match(result.rejected[0]!.reason, /no publish_target found/);
  });

  test("ingestPostStats rejects a malformed row with a validation reason", async () => {
    const { db, postStats } = mod;
    const result = await postStats.ingestPostStats(db, [{ impressions: -1 }]);
    assert.equal(result.inserted, 0);
    assert.equal(result.updated, 0);
    assert.equal(result.rejected.length, 1);
  });

  test("ingestPostStats rejects a non-array body", async () => {
    const { db, postStats } = mod;
    const result = await postStats.ingestPostStats(db, { not: "an array" });
    assert.equal(result.rejected.length, 1);
    assert.match(result.rejected[0]!.reason, /JSON array/);
  });
});
