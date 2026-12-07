// Manual trigger for the post-stats capture routine
// (src/lib/post-stats-capture.ts) — the same code path the daily
// /api/cron/capture-post-stats route runs, invoked directly against a
// real deployment's public endpoints (APP_BASE_URL) rather than
// Vercel's cron trigger. Useful to test end to end before trusting the
// schedule, or to force an out-of-cycle run.
//
// Run with:
//   DATABASE_URL=... APP_BASE_URL=... STATS_INGEST_TOKEN=... \
//     npx tsx scripts/capture-post-stats.ts [--force]
//
// --force bypasses the 30-day gate (job_run_state) so a test run isn't
// blocked by "not due yet" — never pass this from the actual cron
// route, only for manual testing.
import { db } from "../src/db/client";
import { requireEnv } from "../src/lib/env";
import { runPostStatsCapture } from "../src/lib/post-stats-capture";

async function main() {
  const { APP_BASE_URL, STATS_INGEST_TOKEN } = requireEnv("APP_BASE_URL", "STATS_INGEST_TOKEN");
  const force = process.argv.includes("--force");
  const result = await runPostStatsCapture(db, { appBaseUrl: APP_BASE_URL, statsIngestToken: STATS_INGEST_TOKEN, force });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
