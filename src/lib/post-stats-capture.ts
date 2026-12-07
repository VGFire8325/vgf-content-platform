import { eq, inArray } from "drizzle-orm";
import type { db as DbClient } from "@/db/client";
import { contentItems, jobRunState, platformConnections, platformEnum, publishTargets } from "@/db/schema";
import { getOrganizationShareStatistics } from "@/lib/platforms/linkedin";
import { getPinAnalytics } from "@/lib/platforms/pinterest";
import { readSecret } from "@/lib/vault";
import type { IngestResult, Milestone } from "./post-stats";

type DB = typeof DbClient;
type Platform = (typeof platformEnum.enumValues)[number];

// The automated capture routine for the monthly social-performance
// review (PR #9's groundwork: post_stats, the reporting views,
// STATS_INGEST_TOKEN). Runs as its own cron route
// (app/api/cron/capture-post-stats/route.ts), separate from the normal
// job queue (app/api/cron/run-jobs/route.ts) — same pattern as
// refresh-connections/poll-shopify-articles/order-check, all
// standalone periodic sweeps rather than job-queue entries. It calls
// GET /api/post-stats/pending and POST /api/post-stats over real HTTP
// with STATS_INGEST_TOKEN, exactly like an external capture tool
// would, then resolves each pending post's platform-call details
// (external post id, connection, access token) directly from the
// database since this runs inside the same app that owns that data.
//
// Fixed-age snapshots, not a periodic sweep: every post gets measured
// exactly twice — day_7 and day_30 since publish — never before it
// reaches that age, and a post stays "pending" for a milestone until
// it's actually captured, so a missed cron day just catches up on the
// next run rather than being skipped. Runs daily (vercel.json); there
// is no run-level gate — job_run_state (schema.ts) is written after
// every run purely for "when did this last run and what happened,"
// never read to decide whether to run.
//
// Per-platform data availability, confirmed against each platform's
// own API where this environment's outbound proxy allowed checking
// (see each platforms/*.ts function's own comment for exactly what's
// unverified-until-first-live-call):
//   - Pinterest (Pin analytics, GET /v5/pins/{id}/analytics): impressions,
//     saves, clicks (PIN_CLICK), outbound_clicks (OUTBOUND_CLICK).
//   - LinkedIn (Organization Share Statistics): impressions, clicks,
//     reactions (likeCount), comments (commentCount), reposts (shareCount).
// Deliberately NOT populated by either platform:
//   - engagements: LinkedIn's totalShareStatistics does have an
//     `engagement` field, but public documentation disagrees on whether
//     it's a raw count or a rate (0-1) — post_stats.engagements is an
//     integer column, so writing a rate into it would silently store 0
//     for most real posts. Left null rather than guess; ask if you can
//     confirm from your own LinkedIn analytics access which it is.
//   - outbound_clicks for LinkedIn, reactions/comments/reposts for
//     Pinterest: neither platform's API reports these (matches
//     src/db/schema.ts's own postStats column comments).
// Nothing here is a fallback scraper — if a metric turns out to be
// unavailable in practice (not just undocumented), that will show up
// as a per-post failure in the run summary rather than a silent guess.

export const CAPTURE_JOB_NAME = "post_stats_capture";
const DAY_MS = 24 * 60 * 60 * 1000;

function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

interface PendingPostStatJson {
  publishTargetId: string;
  platform: Platform;
  externalPostUrl: string | null;
  publishedAt: string;
  milestone: Milestone;
}

interface CaptureDetail {
  publishTargetId: string;
  platform: Platform;
  externalPostId: string | null;
  accessTokenVaultId: string;
  externalAccountId: string; // LinkedIn: the organization URN. Unused for Pinterest.
}

async function loadCaptureDetails(db: DB, publishTargetIds: string[]): Promise<CaptureDetail[]> {
  if (publishTargetIds.length === 0) return [];
  return db
    .select({
      publishTargetId: publishTargets.id,
      platform: contentItems.platform,
      externalPostId: publishTargets.externalPostId,
      accessTokenVaultId: platformConnections.accessTokenVaultId,
      externalAccountId: platformConnections.externalAccountId,
    })
    .from(publishTargets)
    .innerJoin(contentItems, eq(publishTargets.contentItemId, contentItems.id))
    .innerJoin(platformConnections, eq(publishTargets.platformConnectionId, platformConnections.id))
    .where(inArray(publishTargets.id, publishTargetIds));
}

interface MetricRow {
  impressions?: number | null;
  saves?: number | null;
  clicks?: number | null;
  outbound_clicks?: number | null;
  reactions?: number | null;
  comments?: number | null;
  reposts?: number | null;
}

// One platform API call per post (not per outstanding milestone — see
// groupByPost below), no retry — a failure here (auth rejection, a
// rate limit, an unexpected response shape) is caught by the caller
// and recorded against this one post; it never aborts the rest of the
// run and never loops to retry the same call. A post that keeps
// failing (e.g. a LinkedIn 403 that never clears) simply stays
// pending and gets tried again on tomorrow's run — this function
// itself has no memory of past attempts.
async function captureOneMetrics(db: DB, detail: CaptureDetail, publishedAt: string, now: Date): Promise<MetricRow> {
  if (!detail.externalPostId) {
    throw new Error(`no external post id stored for this ${detail.platform} publish target`);
  }
  const accessToken = await readSecret(db, detail.accessTokenVaultId);

  if (detail.platform === "pinterest") {
    const metrics = await getPinAnalytics(accessToken, detail.externalPostId, dateOnly(new Date(publishedAt)), dateOnly(now));
    return {
      impressions: metrics.impressions,
      saves: metrics.saves,
      clicks: metrics.clicks,
      outbound_clicks: metrics.outboundClicks,
    };
  }
  if (detail.platform === "linkedin") {
    const stats = await getOrganizationShareStatistics(accessToken, detail.externalAccountId, detail.externalPostId);
    return {
      impressions: stats.impressions,
      clicks: stats.clicks,
      reactions: stats.reactions,
      comments: stats.comments,
      reposts: stats.reposts,
    };
  }
  throw new Error(`post-stats capture is not implemented for platform '${detail.platform}'`);
}

export interface CaptureFailure {
  publishTargetId: string;
  platform: Platform;
  reason: string;
}

export interface CaptureRunResult {
  attempted: number; // distinct posts attempted, not post*milestone pairs
  milestonesCaptured: number;
  inserted: number;
  updated: number;
  failures: CaptureFailure[];
  rejected: { row: unknown; reason: string }[];
}

// Purely informational — never read back to gate a run. One row,
// overwritten every run, so job_run_state always shows "when did this
// last run and what happened" without growing unbounded.
async function recordRun(db: DB, now: Date, summary: unknown): Promise<void> {
  const values = { jobName: CAPTURE_JOB_NAME, lastRunAt: now, lastSucceededAt: now, lastSummary: summary, updatedAt: now };
  await db.insert(jobRunState).values(values).onConflictDoUpdate({ target: jobRunState.jobName, set: values });
}

export interface RunPostStatsCaptureOptions {
  appBaseUrl: string;
  statsIngestToken: string;
  now?: Date;
}

// Groups the flat (post, milestone) candidate list from /pending by
// post, so a post with both day_7 and day_30 outstanding at once
// (e.g. after several missed cron days) gets exactly one platform API
// call and, on failure, exactly one failure entry/log line — not one
// per outstanding milestone. This is also what keeps a single day's
// run from ever logging the same failing post more than once: each
// cron tick calls this once, each post appears in the grouped map
// once, so "retry daily, log once per day at most" falls out of the
// daily-cron schedule itself without needing separate dedup state.
function groupByPost(candidates: PendingPostStatJson[]): Map<string, { platform: Platform; publishedAt: string; milestones: Milestone[] }> {
  const grouped = new Map<string, { platform: Platform; publishedAt: string; milestones: Milestone[] }>();
  for (const candidate of candidates) {
    const existing = grouped.get(candidate.publishTargetId);
    if (existing) {
      existing.milestones.push(candidate.milestone);
    } else {
      grouped.set(candidate.publishTargetId, { platform: candidate.platform, publishedAt: candidate.publishedAt, milestones: [candidate.milestone] });
    }
  }
  return grouped;
}

// Orchestrates one capture pass: discover outstanding (post, milestone)
// pairs via GET /api/post-stats/pending, fetch each distinct post's
// metrics once from the platform it was published to, and POST one
// row per outstanding milestone back to /api/post-stats — both calls
// authenticated with STATS_INGEST_TOKEN over real HTTP, exactly as an
// external capture tool would use them.
export async function runPostStatsCapture(db: DB, opts: RunPostStatsCaptureOptions): Promise<CaptureRunResult> {
  const now = opts.now ?? new Date();

  const pendingResponse = await fetch(`${opts.appBaseUrl}/api/post-stats/pending`, {
    headers: { authorization: `Bearer ${opts.statsIngestToken}` },
  });
  if (!pendingResponse.ok) {
    throw new Error(`GET /api/post-stats/pending failed: HTTP ${pendingResponse.status}`);
  }
  const pending = (await pendingResponse.json()) as PendingPostStatJson[];
  const postsByTarget = groupByPost(pending);

  if (postsByTarget.size === 0) {
    const result: CaptureRunResult = { attempted: 0, milestonesCaptured: 0, inserted: 0, updated: 0, failures: [], rejected: [] };
    await recordRun(db, now, result);
    return result;
  }

  const details = await loadCaptureDetails(db, Array.from(postsByTarget.keys()));
  const detailByTarget = new Map(details.map((d) => [d.publishTargetId, d]));

  const rows: ({ publish_target_id: string; milestone: Milestone; age_days: number } & MetricRow)[] = [];
  const failures: CaptureFailure[] = [];

  for (const [publishTargetId, post] of postsByTarget) {
    const detail = detailByTarget.get(publishTargetId);
    if (!detail) {
      failures.push({ publishTargetId, platform: post.platform, reason: "publish target or platform connection not found" });
      continue;
    }
    try {
      const metrics = await captureOneMetrics(db, detail, post.publishedAt, now);
      const ageDays = Math.floor((now.getTime() - new Date(post.publishedAt).getTime()) / DAY_MS);
      for (const milestone of post.milestones) {
        rows.push({ publish_target_id: publishTargetId, milestone, age_days: ageDays, ...metrics });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failures.push({ publishTargetId, platform: post.platform, reason });
      console.error(
        "post-stats capture failed for one post (continuing with the rest of the run):",
        JSON.stringify({ publishTargetId, platform: post.platform, milestones: post.milestones, reason }),
      );
    }
  }

  let ingestResult: IngestResult | null = null;
  if (rows.length > 0) {
    const postResponse = await fetch(`${opts.appBaseUrl}/api/post-stats`, {
      method: "POST",
      headers: { authorization: `Bearer ${opts.statsIngestToken}`, "content-type": "application/json" },
      body: JSON.stringify(rows),
    });
    if (!postResponse.ok) {
      throw new Error(`POST /api/post-stats failed: HTTP ${postResponse.status}`);
    }
    ingestResult = (await postResponse.json()) as IngestResult;
  }

  const result: CaptureRunResult = {
    attempted: postsByTarget.size,
    milestonesCaptured: rows.length,
    inserted: ingestResult?.inserted ?? 0,
    updated: ingestResult?.updated ?? 0,
    failures,
    rejected: ingestResult?.rejected ?? [],
  };
  await recordRun(db, now, result);
  return result;
}
