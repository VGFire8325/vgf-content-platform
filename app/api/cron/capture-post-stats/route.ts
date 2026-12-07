import { db } from "@/db/client";
import { requireEnv } from "@/lib/env";
import { runPostStatsCapture } from "@/lib/post-stats-capture";

export const runtime = "nodejs";

// Fires daily. Each run asks /api/post-stats/pending which published
// posts have reached their day_7 or day_30 age and have no snapshot
// for that milestone yet, fetches each one's metrics once, and POSTs
// the results back. There's no run-level gate — a post that isn't due
// yet (or was already captured for a milestone) simply isn't in
// /pending that day. Never publishes or schedules anything —
// read-only against Pinterest/LinkedIn's analytics APIs, then POSTs
// results to this app's own /api/post-stats using STATS_INGEST_TOKEN,
// the same bearer contract an external capture tool would use.
//
// Gated on CRON_SECRET like every other /api/cron/* route — this is
// "can trigger this route," separate from STATS_INGEST_TOKEN, which
// this route uses internally to call /api/post-stats/pending and
// /api/post-stats once triggered.
//
// Manual test trigger: curl -H "Authorization: Bearer $CRON_SECRET"
// https://<deployment>/api/cron/capture-post-stats — or run
// scripts/capture-post-stats.ts directly.
export async function GET(request: Request) {
  const { CRON_SECRET, APP_BASE_URL, STATS_INGEST_TOKEN } = requireEnv("CRON_SECRET", "APP_BASE_URL", "STATS_INGEST_TOKEN");
  if (request.headers.get("authorization") !== `Bearer ${CRON_SECRET}`) {
    return new Response("Unauthorized", { status: 401 });
  }
  const result = await runPostStatsCapture(db, { appBaseUrl: APP_BASE_URL, statsIngestToken: STATS_INGEST_TOKEN });
  return Response.json(result);
}
