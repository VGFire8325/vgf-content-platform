import { test } from "node:test";
import assert from "node:assert/strict";
import type { db as DbClient } from "@/db/client";
import { articles, contentItems, jobs } from "@/db/schema";
import { decideSyncAction, isArticleLive, shopifyArticleSchema, shouldQueueExtraction, syncArticleFromShopify } from "./shopify-articles";

test("shopifyArticleSchema parses a real-shaped payload", () => {
  const payload = {
    id: 555781750938,
    blog_id: 52721614986,
    title: "5 Best Linear Electric Fireplaces for Your Home in 2026",
    handle: "best-linear-electric-fireplaces-for-your-home",
    body_html: "<p>...</p>",
    tags: "linear, electric fireplace, buying guide",
    published_at: "2021-04-21T12:16:46Z",
    updated_at: "2026-07-28T01:05:08Z",
  };
  const result = shopifyArticleSchema.safeParse(payload);
  assert.equal(result.success, true);
});

const NOW = new Date("2026-08-16T12:00:00Z");

test("isArticleLive is false when published_at is null (draft)", () => {
  assert.equal(isArticleLive(null, NOW), false);
});

test("isArticleLive is false when published_at is in the future (scheduled)", () => {
  assert.equal(isArticleLive("2026-09-01T00:00:00Z", NOW), false);
});

test("isArticleLive is true when published_at is in the past", () => {
  assert.equal(isArticleLive("2026-08-01T00:00:00Z", NOW), true);
});

test("isArticleLive is true when published_at is exactly now", () => {
  assert.equal(isArticleLive(NOW.toISOString(), NOW), true);
});

test("decideSyncAction: brand new article, already live -> created", () => {
  assert.equal(decideSyncAction({ existing: false, wasLive: false, isLive: true, hashChanged: false }), "created");
});

test("decideSyncAction: brand new article, not live yet -> skipped_unpublished", () => {
  assert.equal(decideSyncAction({ existing: false, wasLive: false, isLive: false, hashChanged: false }), "skipped_unpublished");
});

test("decideSyncAction: existing article, still not live -> unchanged (never enqueues while offline)", () => {
  assert.equal(decideSyncAction({ existing: true, wasLive: false, isLive: false, hashChanged: false }), "unchanged");
  assert.equal(decideSyncAction({ existing: true, wasLive: true, isLive: false, hashChanged: true }), "unchanged");
});

test("decideSyncAction: existing article just went live, content unchanged -> published (the actual bug fix)", () => {
  assert.equal(decideSyncAction({ existing: true, wasLive: false, isLive: true, hashChanged: false }), "published");
});

test("decideSyncAction: existing article just went live, content also changed -> still published, not updated", () => {
  assert.equal(decideSyncAction({ existing: true, wasLive: false, isLive: true, hashChanged: true }), "published");
});

test("decideSyncAction: already-live article, no content change -> unchanged (no needless reprocessing)", () => {
  assert.equal(decideSyncAction({ existing: true, wasLive: true, isLive: true, hashChanged: false }), "unchanged");
});

test("decideSyncAction: already-live article, real content edit -> updated", () => {
  assert.equal(decideSyncAction({ existing: true, wasLive: true, isLive: true, hashChanged: true }), "updated");
});

test("shouldQueueExtraction: a brand new article always gets its posts", () => {
  assert.equal(shouldQueueExtraction("created", false), true);
});

test("shouldQueueExtraction: an article that already has posts is never redone by a sync", () => {
  assert.equal(shouldQueueExtraction("updated", true), false);
  assert.equal(shouldQueueExtraction("published", true), false);
});

test("shouldQueueExtraction: an article still without posts is picked up when edited or published", () => {
  assert.equal(shouldQueueExtraction("updated", false), true);
  assert.equal(shouldQueueExtraction("published", false), true);
});

test("shouldQueueExtraction: unchanged and unpublished articles never queue", () => {
  for (const hasPosts of [true, false]) {
    assert.equal(shouldQueueExtraction("unchanged", hasPosts), false);
    assert.equal(shouldQueueExtraction("skipped_unpublished", hasPosts), false);
  }
});

// Minimal stand-in for the drizzle client: one article at most, and a
// record of what syncArticleFromShopify writes.
function fakeDb(stored: Record<string, unknown> | null, postCount: number) {
  const queued: unknown[] = [];
  const articleUpdates: Record<string, unknown>[] = [];
  const articleInserts: Record<string, unknown>[] = [];
  const rowsFor = (table: unknown) => {
    if (table === articles) return stored ? [stored] : [];
    if (table === contentItems) return Array.from({ length: postCount }, (_, i) => ({ id: `post-${i}` }));
    throw new Error("Unexpected table read");
  };
  const db = {
    select: () => ({
      from: (table: unknown) => ({ where: () => ({ limit: async (n: number) => rowsFor(table).slice(0, n) }) }),
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => ({
        returning: async () => {
          if (table === jobs) queued.push(values);
          else if (table === articles) articleInserts.push(values);
          else throw new Error("Unexpected table insert");
          return [{ id: "new-id", ...values }];
        },
      }),
    }),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          assert.equal(table, articles);
          articleUpdates.push(values);
        },
      }),
    }),
  } as unknown as typeof DbClient;
  return { db, queued, articleUpdates, articleInserts };
}

const LIVE_PAYLOAD = {
  id: 1,
  blog_id: 2,
  title: "New title",
  handle: "guide",
  body_html: "<p>Edited body.</p>",
  tags: "guide",
  published_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-12-27T14:00:00Z",
};
const STORED = {
  id: "article-1",
  contentHash: "hash-of-the-old-body",
  shopifyPublishedAt: new Date("2026-01-01T00:00:00Z"),
  status: "processed",
};

test("syncArticleFromShopify: editing an article that has posts refreshes the copy and queues nothing", async () => {
  const { db, queued, articleUpdates } = fakeDb(STORED, 2);
  const result = await syncArticleFromShopify(db, LIVE_PAYLOAD);
  assert.deepEqual(result, { status: "updated", articleId: "article-1", extractionQueued: false });
  assert.equal(queued.length, 0);
  assert.equal(articleUpdates[0]?.title, "New title");
  assert.equal(articleUpdates[0]?.bodyHtml, "<p>Edited body.</p>");
  assert.equal("status" in articleUpdates[0]!, false);
});

test("syncArticleFromShopify: republishing an article that has posts queues nothing", async () => {
  const { db, queued } = fakeDb({ ...STORED, shopifyPublishedAt: null }, 1);
  const result = await syncArticleFromShopify(db, LIVE_PAYLOAD);
  assert.deepEqual(result, { status: "published", articleId: "article-1", extractionQueued: false });
  assert.equal(queued.length, 0);
});

test("syncArticleFromShopify: editing an article that never got posts queues one extraction", async () => {
  const { db, queued, articleUpdates } = fakeDb({ ...STORED, status: "new" }, 0);
  const result = await syncArticleFromShopify(db, LIVE_PAYLOAD);
  assert.equal(result.extractionQueued, true);
  assert.equal(queued.length, 1);
  assert.equal(articleUpdates[0]?.status, "new");
});

test("syncArticleFromShopify: a brand new live article is stored and queues one extraction", async () => {
  const { db, queued, articleInserts } = fakeDb(null, 0);
  const result = await syncArticleFromShopify(db, LIVE_PAYLOAD);
  assert.deepEqual(result, { status: "created", articleId: "new-id", extractionQueued: true });
  assert.equal(articleInserts.length, 1);
  assert.equal(queued.length, 1);
  assert.equal((queued[0] as { jobType: string }).jobType, "extract_article");
});
