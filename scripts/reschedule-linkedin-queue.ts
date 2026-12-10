// One-time reschedule for Spec P1 (Dec 2026 review): moves every
// currently-scheduled (not yet published) LinkedIn publish_target into
// the new Tue/Wed/Thu 8:30-10:30 America/New_York window, capped at
// 3/week (see nextLinkedInPublishSlot in src/lib/scheduling.ts) —
// without this, posts already queued under the old "+24h from the last
// post" cadence would keep going out at whatever drifted 1:40-2:40 AM
// Eastern slot they already had.
//
// Preserves each item's relative order (processed oldest-scheduled
// first) and also updates the matching pending publish_post job's
// run_at, so the cron runner actually fires at the new time instead of
// the old one. Counts already-published/publishing LinkedIn posts
// toward each week's cap so the reschedule doesn't exceed 3/week
// including posts that already went out this week.
//
// Dry run by default: prints each item's old -> new slot and writes
// nothing. Pass --apply to write.
//
// Run with:
//   DATABASE_URL=... npx tsx scripts/reschedule-linkedin-queue.ts          # dry run
//   DATABASE_URL=... npx tsx scripts/reschedule-linkedin-queue.ts --apply  # writes
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../src/db/client";
import { articles, contentItems, jobs, platformConnections, publishTargets } from "../src/db/schema";
import { LINKEDIN_TIMEZONE, nextLinkedInPublishSlot } from "../src/lib/scheduling";

const APPLY = process.argv.includes("--apply");

function mondayWeekKeyFor(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: LINKEDIN_TIMEZONE,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  const offsetFromMonday: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const offset = offsetFromMonday[get("weekday")] ?? 0;
  const monday = new Date(Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day"))));
  monday.setUTCDate(monday.getUTCDate() - offset);
  return monday.toISOString().slice(0, 10);
}

async function main() {
  const liveRows = await db
    .select({ scheduledAt: publishTargets.scheduledAt })
    .from(publishTargets)
    .innerJoin(platformConnections, eq(publishTargets.platformConnectionId, platformConnections.id))
    .where(and(eq(platformConnections.platform, "linkedin"), inArray(publishTargets.status, ["publishing", "published"])));

  const countsByWeek: Record<string, number> = {};
  for (const row of liveRows) {
    const key = mondayWeekKeyFor(row.scheduledAt);
    countsByWeek[key] = (countsByWeek[key] ?? 0) + 1;
  }

  const queued = await db
    .select({
      publishTargetId: publishTargets.id,
      scheduledAt: publishTargets.scheduledAt,
      articleHandle: articles.handle,
    })
    .from(publishTargets)
    .innerJoin(platformConnections, eq(publishTargets.platformConnectionId, platformConnections.id))
    .innerJoin(contentItems, eq(publishTargets.contentItemId, contentItems.id))
    .innerJoin(articles, eq(contentItems.articleId, articles.id))
    .where(and(eq(platformConnections.platform, "linkedin"), eq(publishTargets.status, "scheduled")))
    .orderBy(asc(publishTargets.scheduledAt));

  console.log(`${queued.length} scheduled LinkedIn publish_target(s) to reschedule.\n`);

  let cursor = new Date();
  for (const row of queued) {
    const newSlot = nextLinkedInPublishSlot(cursor, (weekKey) => countsByWeek[weekKey] ?? 0);
    const weekKey = mondayWeekKeyFor(newSlot);
    countsByWeek[weekKey] = (countsByWeek[weekKey] ?? 0) + 1;
    cursor = newSlot;

    console.log(`  "${row.articleHandle}"  ${row.scheduledAt.toISOString()}  ->  ${newSlot.toISOString()}`);

    if (APPLY) {
      await db.update(publishTargets).set({ scheduledAt: newSlot }).where(eq(publishTargets.id, row.publishTargetId));
      await db
        .update(jobs)
        .set({ runAt: newSlot })
        .where(
          and(
            eq(jobs.jobType, "publish_post"),
            eq(jobs.status, "pending"),
            sql`${jobs.payload}->>'publishTargetId' = ${row.publishTargetId}`,
          ),
        );
    }
  }

  console.log(`\n${queued.length} item(s) ${APPLY ? "rescheduled" : "would be rescheduled"}` + (APPLY ? "." : " — pass --apply to write."));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
