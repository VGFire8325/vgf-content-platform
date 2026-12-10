import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import type { db as DbClient } from "@/db/client";
import { contentItems, platformEnum, postStats, publishTargets } from "@/db/schema";

type DB = typeof DbClient;
type Platform = (typeof platformEnum.enumValues)[number];

// === GET /api/post-stats/pending ===

export const MILESTONES = [
  { name: "day_7" as const, days: 7 },
  { name: "day_30" as const, days: 30 },
];
export type Milestone = (typeof MILESTONES)[number]["name"];

function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export interface PendingPostStat {
  publishTargetId: string;
  platform: Platform;
  externalPostUrl: string | null;
  publishedAt: Date;
  // Which fixed-age checkpoint is outstanding for this post — a post
  // can appear twice (once per milestone) if both are outstanding at
  // once, e.g. after several missed cron days.
  milestone: Milestone;
}

// Published posts due for a day_7 or day_30 snapshot: for each
// milestone independently, a post qualifies once it has reached that
// age (never before — "reached", not "crossed within some window") and
// has no post_stats row for that milestone yet. A missed cron day just
// means the post stays pending until it's eventually captured — there
// is no recapture window to fall outside of, unlike the old
// time-since-last-capture design this replaced. A target the capture
// routine has marked statsUnavailableAt (src/db/schema.ts — e.g. a
// LinkedIn share that's permanently gone) is excluded outright: it
// stays excluded for every future milestone too, not just the one
// that failed, since there's nothing left to measure.
export async function listPendingPostStats(db: DB, opts: { platform?: Platform | null; now?: Date } = {}): Promise<PendingPostStat[]> {
  const now = opts.now ?? new Date();

  const rows = await db
    .select({
      publishTargetId: publishTargets.id,
      platform: contentItems.platform,
      externalPostUrl: publishTargets.externalPostUrl,
      publishedAt: publishTargets.publishedAt,
    })
    .from(publishTargets)
    .innerJoin(contentItems, eq(publishTargets.contentItemId, contentItems.id))
    .where(
      and(
        eq(publishTargets.status, "published"),
        isNull(publishTargets.statsUnavailableAt),
        opts.platform ? eq(contentItems.platform, opts.platform) : undefined,
      ),
    );

  const rowsWithPublishedAt = rows.filter((r): r is typeof r & { publishedAt: Date } => r.publishedAt !== null);
  if (rowsWithPublishedAt.length === 0) return [];

  const existing = await db
    .select({ publishTargetId: postStats.publishTargetId, milestone: postStats.milestone })
    .from(postStats)
    .where(inArray(postStats.publishTargetId, rowsWithPublishedAt.map((r) => r.publishTargetId)));

  const captured = new Set(existing.map((e) => `${e.publishTargetId}:${e.milestone}`));

  const pending: PendingPostStat[] = [];
  for (const row of rowsWithPublishedAt) {
    const ageMs = now.getTime() - row.publishedAt.getTime();
    for (const milestone of MILESTONES) {
      if (ageMs < milestone.days * 24 * 60 * 60 * 1000) continue; // never before reaching the milestone
      if (captured.has(`${row.publishTargetId}:${milestone.name}`)) continue; // already captured
      pending.push({
        publishTargetId: row.publishTargetId,
        platform: row.platform,
        externalPostUrl: row.externalPostUrl,
        publishedAt: row.publishedAt,
        milestone: milestone.name,
      });
    }
  }
  return pending;
}

// === POST /api/post-stats ===

const nonNegativeIntOrNull = z.number().int().nonnegative().nullable().optional();

export const postStatIngestRowSchema = z
  .object({
    publish_target_id: z.string().uuid().optional(),
    external_post_url: z.string().min(1).optional(),
    milestone: z.enum(["day_7", "day_30"]),
    // The post's real elapsed age in days at capture — see schema.ts's
    // ageDays comment for why this isn't always exactly 7 or 30.
    age_days: z.number().int().nonnegative(),
    impressions: nonNegativeIntOrNull,
    saves: nonNegativeIntOrNull,
    clicks: nonNegativeIntOrNull,
    outbound_clicks: nonNegativeIntOrNull,
    reactions: nonNegativeIntOrNull,
    comments: nonNegativeIntOrNull,
    reposts: nonNegativeIntOrNull,
    engagements: nonNegativeIntOrNull,
    captured_on: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "captured_on must be YYYY-MM-DD")
      .optional(),
  })
  .refine((row) => Boolean(row.publish_target_id || row.external_post_url), {
    message: "one of publish_target_id or external_post_url is required",
  });

export type PostStatIngestRow = z.infer<typeof postStatIngestRowSchema>;

export interface IngestResult {
  inserted: number;
  updated: number;
  rejected: { row: unknown; reason: string }[];
}

// Upserts on (publish_target_id, milestone) — the unique index added
// in migration 0017, replacing 0014's (publish_target_id, captured_on)
// — so a re-run of the same milestone (a retry, or someone rerunning
// it by hand) corrects that milestone's numbers in place rather than
// piling up duplicate snapshots, and a post can never end up with two
// day_7 rows. Processes rows one at a time (not a single bulk
// statement) so each row can be individually validated/rejected and
// counted as inserted vs. updated, which a single ON CONFLICT
// statement can't distinguish.
export async function ingestPostStats(db: DB, body: unknown): Promise<IngestResult> {
  const result: IngestResult = { inserted: 0, updated: 0, rejected: [] };

  const arraySchema = z.array(z.unknown());
  const arrayParsed = arraySchema.safeParse(body);
  if (!arrayParsed.success) {
    result.rejected.push({ row: body, reason: "request body must be a JSON array" });
    return result;
  }

  for (const rawRow of arrayParsed.data) {
    const parsed = postStatIngestRowSchema.safeParse(rawRow);
    if (!parsed.success) {
      result.rejected.push({ row: rawRow, reason: parsed.error.issues.map((i) => i.message).join("; ") });
      continue;
    }
    const row = parsed.data;

    const lookupCondition = row.publish_target_id
      ? eq(publishTargets.id, row.publish_target_id)
      : eq(publishTargets.externalPostUrl, row.external_post_url!);

    const [target] = await db
      .select({ id: publishTargets.id, platform: contentItems.platform, externalPostId: publishTargets.externalPostId })
      .from(publishTargets)
      .innerJoin(contentItems, eq(publishTargets.contentItemId, contentItems.id))
      .where(lookupCondition)
      .limit(1);
    if (!target) {
      const identifier = row.publish_target_id ? `publish_target_id ${row.publish_target_id}` : `external_post_url ${row.external_post_url}`;
      result.rejected.push({ row: rawRow, reason: `no publish_target found for ${identifier}` });
      continue;
    }

    const values = {
      publishTargetId: target.id,
      platform: target.platform,
      externalPostId: target.externalPostId ?? "",
      milestone: row.milestone,
      ageDays: row.age_days,
      impressions: row.impressions ?? null,
      saves: row.saves ?? null,
      clicks: row.clicks ?? null,
      outboundClicks: row.outbound_clicks ?? null,
      reactions: row.reactions ?? null,
      comments: row.comments ?? null,
      reposts: row.reposts ?? null,
      engagements: row.engagements ?? null,
      capturedOn: row.captured_on ?? dateOnly(new Date()),
      fetchedAt: new Date(),
    };

    const [existing] = await db
      .select({ id: postStats.id })
      .from(postStats)
      .where(and(eq(postStats.publishTargetId, target.id), eq(postStats.milestone, row.milestone)))
      .limit(1);

    if (existing) {
      await db.update(postStats).set(values).where(eq(postStats.id, existing.id));
      result.updated += 1;
    } else {
      await db.insert(postStats).values(values);
      result.inserted += 1;
    }
  }

  return result;
}

// Shared bearer-token check for both post-stats endpoints — a plain
// equality check against STATS_INGEST_TOKEN, never logged. Returns
// true/false rather than throwing so a route can return its own 401
// Response without this helper constructing one (keeps Response
// construction, and thus any accidental echoing of the header, out of
// this shared, more-widely-reviewed function).
export function isAuthorizedStatsIngestRequest(request: Request, token: string): boolean {
  const authHeader = request.headers.get("authorization");
  return authHeader === `Bearer ${token}`;
}
