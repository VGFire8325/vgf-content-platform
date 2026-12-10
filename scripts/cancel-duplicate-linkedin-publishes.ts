// One-time cleanup for Spec P2 (Dec 2026 review): "articles still
// repost within days" turned out to be a backlog of pre-existing
// publish_targets, not a live bug in the generation-time gate itself
// (which is fixed separately — see mostRecentLinkedInPost and the new
// pre-publish guard in app/api/cron/run-jobs/route.ts). Most of these
// duplicate rows were created before the no-repeat gate existed at all
// (pre-2026-10-08), or came from the normal pipeline and a campaign
// stream (e.g. the evergreen "blitz") independently posting the same
// article, since the gate used to be scoped per-campaign.
//
// For every article with more than one still-live (scheduled,
// publishing, published, or failed_retrying) LinkedIn publish_target,
// keeps one winner — the already-published one if there is one,
// otherwise the earliest-scheduled — and CANCELS (never deletes) every
// other one that falls inside the repost gap of the winner's
// content_item, logging each cancellation to publish_log and printing
// it here. A pair far enough apart to not be "repeating too soon" by
// the gate's own definition is left alone — this is a duplicate
// cleanup, not a blanket one-post-per-article rule.
//
// Dry run by default: prints what it would cancel and writes nothing.
// Pass --apply to write.
//
// Run with:
//   DATABASE_URL=... npx tsx scripts/cancel-duplicate-linkedin-publishes.ts          # dry run
//   DATABASE_URL=... npx tsx scripts/cancel-duplicate-linkedin-publishes.ts --apply  # writes
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../src/db/client";
import { articles, contentItems, publishLog, publishTargets } from "../src/db/schema";
import { optionalEnvInt } from "../src/lib/env";
import { DEFAULT_LINKEDIN_REPOST_GAP_DAYS, isWithinLinkedInRepostGap } from "../src/lib/repost-policy";

const APPLY = process.argv.includes("--apply");

const LIVE_STATUSES = ["scheduled", "publishing", "published", "failed_retrying"] as const;

interface Row {
  publishTargetId: string;
  status: string;
  scheduledAt: Date;
  contentItemId: string;
  articleId: string;
  createdAt: Date;
  articleHandle: string;
}

function withinGapOfEachOther(a: Date, b: Date, gapDays: number): boolean {
  const [earlier, later] = a.getTime() <= b.getTime() ? [a, b] : [b, a];
  return isWithinLinkedInRepostGap(earlier, later, gapDays);
}

async function main() {
  const gapDays = optionalEnvInt("LINKEDIN_REPOST_GAP_DAYS", DEFAULT_LINKEDIN_REPOST_GAP_DAYS);

  const rows: Row[] = await db
    .select({
      publishTargetId: publishTargets.id,
      status: publishTargets.status,
      scheduledAt: publishTargets.scheduledAt,
      contentItemId: contentItems.id,
      articleId: contentItems.articleId,
      createdAt: contentItems.createdAt,
      articleHandle: articles.handle,
    })
    .from(publishTargets)
    .innerJoin(contentItems, eq(publishTargets.contentItemId, contentItems.id))
    .innerJoin(articles, eq(contentItems.articleId, articles.id))
    .where(and(eq(contentItems.platform, "linkedin"), inArray(publishTargets.status, LIVE_STATUSES)));

  const byArticle = new Map<string, Row[]>();
  for (const row of rows) {
    const list = byArticle.get(row.articleId) ?? [];
    list.push(row);
    byArticle.set(row.articleId, list);
  }

  let canceled = 0;
  for (const group of byArticle.values()) {
    if (group.length < 2) continue;

    const published = group.find((r) => r.status === "published");
    const sortedByScheduledAt = [...group].sort((a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime());
    const winner = published ?? sortedByScheduledAt[0]!;

    for (const row of group) {
      if (row.publishTargetId === winner.publishTargetId) continue;
      // Never cancel a row that's already published — that post is
      // already live on LinkedIn, so there's nothing to cancel, only
      // the still-queued duplicates sitting behind it.
      if (row.status === "published") continue;
      if (!withinGapOfEachOther(row.createdAt, winner.createdAt, gapDays)) continue; // genuinely spaced apart — not a duplicate

      canceled += 1;
      console.log(
        `  CANCEL publish_target ${row.publishTargetId} (content_item ${row.contentItemId}, "${row.articleHandle}", was ${row.status}) — keeping ${winner.publishTargetId} (content_item ${winner.contentItemId})`,
      );
      if (APPLY) {
        await db.update(publishTargets).set({ status: "canceled" }).where(eq(publishTargets.id, row.publishTargetId));
        await db.insert(publishLog).values({
          publishTargetId: row.publishTargetId,
          eventType: "canceled",
          detail: {
            reason: "duplicate_linkedin_post_within_repost_gap_cleanup",
            keptPublishTargetId: winner.publishTargetId,
            keptContentItemId: winner.contentItemId,
          },
        });
      }
    }
  }

  console.log(`\n${canceled} duplicate publish_target(s) ${APPLY ? "canceled" : "would be canceled"}` + (APPLY ? "." : " — pass --apply to write."));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
