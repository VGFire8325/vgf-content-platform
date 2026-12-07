import { eq, inArray } from "drizzle-orm";
import type { db as DbClient } from "@/db/client";
import { contentItems, jobRunState, platformConnections, platformEnum, publishTargets } from "@/db/schema";
import { getOrganizationShareStatistics } from "@/lib/platforms/linkedin";
import { getPinAnalytics } from "@/lib/platforms/pinterest";
import { readSecret } from "@/lib/vault";
import type { IngestResult } from "./post-stats";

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
export const CAPTURE_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
export const CAPTURE_MIN_POST_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function dateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// Pure — unit-testable without a database. null (never captured
// successfully) is always due.
export function isCaptureDue(lastSucceededAt: Date | null, now: Date = new Date()): boolean {
  if (lastSucceededAt === null) return true;
  return now.getTime() - lastSucceededAt.getTime() >= CAPTURE_INTERVAL_MS;
}

interface PendingPostStatJson {
  publishTargetId: string;
  platform: Platform;
  externalPostUrl: string | null;
  publishedAt: string;
  lastCapturedOn: string | null;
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

// One platform API call per post, no retry — a failure here (auth
// rejection, a rate limit, an unexpected response shape) is caught by
// the caller and recorded against this one post; it never aborts the
// rest of the run and never loops to retry the same call.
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
  skipped: boolean;
  reason?: string;
  nextDueAt?: string;
  attempted: number;
  captured: number;
  inserted: number;
  updated: number;
  failures: CaptureFailure[];
  rejected: { row: unknown; reason: string }[];
}

async function recordRun(db: DB, now: Date, summary: unknown): Promise<void> {
  const values = { jobName: CAPTURE_JOB_NAME, lastRunAt: now, lastSucceededAt: now, lastSummary: summary, updatedAt: now };
  await db.insert(jobRunState).values(values).onConflictDoUpdate({ target: jobRunState.jobName, set: values });
}

export interface RunPostStatsCaptureOptions {
  appBaseUrl: string;
  statsIngestToken: string;
  now?: Date;
  // Bypasses the 30-day gate — for the manual-trigger script/testing
  // only; the cron route itself never sets this.
  force?: boolean;
}

function emptyResult(): CaptureRunResult {
  return { skipped: false, attempted: 0, captured: 0, inserted: 0, updated: 0, failures: [], rejected: [] };
}

// Orchestrates one capture pass: gate on the 30-day interval, discover
// pending posts via GET /api/post-stats/pending, fetch each one's
// metrics from the platform it was published to, and POST the results
// back to /api/post-stats — both calls authenticated with
// STATS_INGEST_TOKEN over real HTTP, exactly as an external capture
// tool would use them. The 30-day clock is set on any run that
// completes end to end, even one that captured zero rows (nothing
// pending, or every post failed) — see the jobRunState comment in
// schema.ts for why.
export async function runPostStatsCapture(db: DB, opts: RunPostStatsCaptureOptions): Promise<CaptureRunResult> {
  const now = opts.now ?? new Date();

  const [state] = await db.select().from(jobRunState).where(eq(jobRunState.jobName, CAPTURE_JOB_NAME)).limit(1);
  const lastSucceededAt = state?.lastSucceededAt ?? null;

  if (!opts.force && !isCaptureDue(lastSucceededAt, now)) {
    const nextDueAt = new Date(lastSucceededAt!.getTime() + CAPTURE_INTERVAL_MS);
    return { ...emptyResult(), skipped: true, reason: "not due yet", nextDueAt: nextDueAt.toISOString() };
  }

  const pendingResponse = await fetch(`${opts.appBaseUrl}/api/post-stats/pending`, {
    headers: { authorization: `Bearer ${opts.statsIngestToken}` },
  });
  if (!pendingResponse.ok) {
    throw new Error(`GET /api/post-stats/pending failed: HTTP ${pendingResponse.status}`);
  }
  const pending = (await pendingResponse.json()) as PendingPostStatJson[];

  // listPendingPostStats (src/lib/post-stats.ts) already applies its
  // own "at least 3 days old, not recaptured within 7 days" rule — this
  // is this routine's own, stricter age floor on top of that (the
  // brief calls for 14 days minimum before a post counts as capturable
  // at all).
  const minPublishedAt = now.getTime() - CAPTURE_MIN_POST_AGE_MS;
  const candidates = pending.filter((p) => new Date(p.publishedAt).getTime() <= minPublishedAt);

  if (candidates.length === 0) {
    await recordRun(db, now, { attempted: 0, captured: 0, failures: [] });
    return emptyResult();
  }

  const details = await loadCaptureDetails(db, candidates.map((c) => c.publishTargetId));
  const detailByTarget = new Map(details.map((d) => [d.publishTargetId, d]));

  const rows: ({ publish_target_id: string } & MetricRow)[] = [];
  const failures: CaptureFailure[] = [];

  for (const candidate of candidates) {
    const detail = detailByTarget.get(candidate.publishTargetId);
    if (!detail) {
      failures.push({ publishTargetId: candidate.publishTargetId, platform: candidate.platform, reason: "publish target or platform connection not found" });
      continue;
    }
    try {
      const metrics = await captureOneMetrics(db, detail, candidate.publishedAt, now);
      rows.push({ publish_target_id: candidate.publishTargetId, ...metrics });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failures.push({ publishTargetId: candidate.publishTargetId, platform: candidate.platform, reason });
      console.error(
        "post-stats capture failed for one post (continuing with the rest of the run):",
        JSON.stringify({ publishTargetId: candidate.publishTargetId, platform: candidate.platform, reason }),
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
    skipped: false,
    attempted: candidates.length,
    captured: rows.length,
    inserted: ingestResult?.inserted ?? 0,
    updated: ingestResult?.updated ?? 0,
    failures,
    rejected: ingestResult?.rejected ?? [],
  };
  await recordRun(db, now, result);
  return result;
}
