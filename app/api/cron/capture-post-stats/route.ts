import { db } from "@/db/client";
import { requireEnv } from "@/lib/env";
import { runPostStatsCapture } from "@/lib/post-stats-capture";

export const runtime = "nodejs";

// Daily tick for a job that actually wants to run every 30 days —
// Vercel cron doesn't offer a 30-day schedule, so this fires daily and
// runPostStatsCapture (src/lib/post-stats-capture.ts) skips itself
// until 30 days have passed since its last successful run (recorded in
// job_run_state, so the interval survives a redeploy/restart). Never
// publishes or schedules anything — read-only against Pinterest/
// LinkedIn's analytics APIs, then POSTs results to this app's own
// /api/post-stats using STATS_INGEST_TOKEN, the same bearer contract
// an external capture tool would use.
//
// Gated on CRON_SECRET like every other /api/cron/* route — this is
// "can trigger this route," separate from STATS_INGEST_TOKEN, which
// this route uses internally to call /api/post-stats/pending and
// /api/post-stats once triggered.
//
// Manual test trigger: curl -H "Authorization: Bearer $CRON_SECRET"
// https://<deployment>/api/cron/capture-post-stats — or, to bypass the
// 30-day gate for a one-off test, run scripts/capture-post-stats.ts
// with --force.
export async function GET(request: Request) {
  const { CRON_SECRET, APP_BASE_URL, STATS_INGEST_TOKEN } = requireEnv("CRON_SECRET", "APP_BASE_URL", "STATS_INGEST_TOKEN");
  if (request.headers.get("authorization") !== `Bearer ${CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }
  const result = await runPostStatsCapture(db, { appBaseUrl: APP_BASE_URL, statsIngestToken: STATS_INGEST_TOKEN });
  return Response.json(result);
}
