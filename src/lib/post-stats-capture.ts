import { eq, inArray } from "drizzle-orm";
import type { db as DbClient } from "@/db/client";
import { contentItems, jobRunState, platformConnections, platformEnum, publishTargets } from "@/db/schema";
import { getOrganizationShareStatistics } from "@/lib/platforms/linkedin";
import { getPinAnalytics } from "@/lib/platforms/pinterest";
import { LinkedInShareNotFoundError } from "@/lib/platforms/errors";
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
// as a failure in the run summary (grouped by reason — see
// CaptureFailureGroup below) rather than a silent guess.

export const CAPTURE_JOB_NAME = "post_stats_capture";
const DAY_MS = 24 * 60 * 60 * 1000;

function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// LinkedIn's "Unable to get activityIds..." message (and conceivably
// others) embeds the exact share/organization URN it was asked about
// — unique per post, so grouping on the raw message would never merge
// two posts failing for the same underlying reason. Strips any
// urn:li:<type>:<id> before a failure/skip is grouped or logged.
const URN_PATTERN = /urn:li:[a-zA-Z]+:\d+/g;
function normalizeFailureReason(reason: string): string {
  return reason.replace(URN_PATTERN, "<urn>");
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

// Permanently removes a target from every future pending list
// (listPendingPostStats excludes anything with statsUnavailableAt
// set) — only called for an error classified as permanent (currently
// just LinkedInShareNotFoundError), never for a 401/403/5xx/network
// failure, which must keep retrying.
async function markStatsUnavailable(db: DB, publishTargetId: string, reason: string, now: Date): Promise<void> {
  await db.update(publishTargets).set({ statsUnavailableAt: now, statsUnavailableReason: reason }).where(eq(publishTargets.id, publishTargetId));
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

// Grouped by (platform, reason) rather than one entry per post — a
// systemic failure (every LinkedIn post rejected the same way, as
// actually happened in production on 2026-12-07) would otherwise leave
// job_run_state.last_summary an 80+-line wall of near-identical
// entries. sampleErrorDetails carries one example's full
// errorDetails (see errors.ts's classifyLinkedInError), not just the
// generic message, without repeating it per post. Used both for
// failures (keep retrying) and skipped (marked permanently
// unmeasurable, see CaptureRunResult.skipped) — same shape, same
// grouping logic, two different outcomes.
export interface CaptureFailureGroup {
  platform: Platform;
  reason: string;
  count: number;
  samplePublishTargetIds: string[];
  sampleErrorDetails?: unknown;
}

export interface CaptureRunResult {
  attempted: number; // distinct posts attempted, not post*milestone pairs
  milestonesCaptured: number;
  inserted: number;
  updated: number;
  failures: CaptureFailureGroup[];
  // Posts newly marked statsUnavailableAt this run (a permanent
  // failure — see LinkedInShareNotFoundError) — distinct from
  // `failures`, which keep retrying daily. A post marked in an
  // earlier run never reaches this run at all (excluded by
  // listPendingPostStats), so this only ever reflects *this* run's
  // new marks, not a running total.
  skipped: CaptureFailureGroup[];
  rejected: { row: unknown; reason: string }[];
}

const MAX_FAILURE_SAMPLE_IDS = 5;

interface RawFailure {
  publishTargetId: string;
  platform: Platform;
  reason: string;
  errorDetails?: unknown;
}

function groupFailures(raw: RawFailure[]): CaptureFailureGroup[] {
  const groups = new Map<string, CaptureFailureGroup>();
  for (const f of raw) {
    const key = `${f.platform}:${f.reason}`;
    const existing = groups.get(key);
    if (existing) {
      existing.count += 1;
      if (existing.samplePublishTargetIds.length < MAX_FAILURE_SAMPLE_IDS) {
        existing.samplePublishTargetIds.push(f.publishTargetId);
      }
    } else {
      groups.set(key, {
        platform: f.platform,
        reason: f.reason,
        count: 1,
        samplePublishTargetIds: [f.publishTargetId],
        sampleErrorDetails: f.errorDetails,
      });
    }
  }
  return Array.from(groups.values());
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
// call and, on failure, exactly one failure entry — not one per
// outstanding milestone. Combined with groupFailures below (which
// further collapses many posts failing the same way into one log
// line) and the daily-only cron schedule, this is what keeps "retry
// daily, log a repeatedly-failing post at most once a day" true
// without needing separate per-post dedup state.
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
    const result: CaptureRunResult = { attempted: 0, milestonesCaptured: 0, inserted: 0, updated: 0, failures: [], skipped: [], rejected: [] };
    await recordRun(db, now, result);
    return result;
  }

  const details = await loadCaptureDetails(db, Array.from(postsByTarget.keys()));
  const detailByTarget = new Map(details.map((d) => [d.publishTargetId, d]));

  const rows: ({ publish_target_id: string; milestone: Milestone; age_days: number } & MetricRow)[] = [];
  const rawFailures: RawFailure[] = [];
  const rawSkipped: RawFailure[] = [];

  for (const [publishTargetId, post] of postsByTarget) {
    const detail = detailByTarget.get(publishTargetId);
    if (!detail) {
      rawFailures.push({ publishTargetId, platform: post.platform, reason: "publish target or platform connection not found" });
      continue;
    }
    try {
      const metrics = await captureOneMetrics(db, detail, post.publishedAt, now);
      const ageDays = Math.floor((now.getTime() - new Date(post.publishedAt).getTime()) / DAY_MS);
      for (const milestone of post.milestones) {
        rows.push({ publish_target_id: publishTargetId, milestone, age_days: ageDays, ...metrics });
      }
    } catch (err) {
      const reason = normalizeFailureReason(err instanceof Error ? err.message : String(err));
      const errorDetails = err && typeof err === "object" && "errorDetails" in err ? (err as { errorDetails?: unknown }).errorDetails : undefined;
      if (err instanceof LinkedInShareNotFoundError) {
        await markStatsUnavailable(db, publishTargetId, reason, now);
        rawSkipped.push({ publishTargetId, platform: post.platform, reason, errorDetails });
      } else {
        rawFailures.push({ publishTargetId, platform: post.platform, reason, errorDetails });
      }
    }
  }

  // One compact log line per distinct (platform, reason) — not one per
  // post — so a systemic failure affecting dozens of posts (every
  // LinkedIn call rejected the same way, as actually happened
  // 2026-12-07) shows up as one line with a count and a sample, not a
  // wall of near-identical entries.
  const failures = groupFailures(rawFailures);
  for (const group of failures) {
    console.error(
      "post-stats capture: posts failing with the same reason (continuing with the rest of the run):",
      JSON.stringify({ platform: group.platform, reason: group.reason, count: group.count, samplePublishTargetIds: group.samplePublishTargetIds, sampleErrorDetails: group.sampleErrorDetails }),
    );
  }

  const skipped = groupFailures(rawSkipped);
  for (const group of skipped) {
    console.error(
      "post-stats capture: posts marked permanently not measurable (won't be retried again):",
      JSON.stringify({ platform: group.platform, reason: group.reason, count: group.count, samplePublishTargetIds: group.samplePublishTargetIds }),
    );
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
    skipped,
    rejected: ingestResult?.rejected ?? [],
  };
  await recordRun(db, now, result);
  return result;
}
