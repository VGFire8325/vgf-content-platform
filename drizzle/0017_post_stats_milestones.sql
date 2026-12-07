-- Replaces migration 0014's unique index with one on
-- (publish_target_id, milestone) instead of (publish_target_id,
-- captured_on) — the capture routine now takes two fixed snapshots
-- per post (day_7, day_30) rather than one per calendar day, so the
-- old key no longer matches what should be unique. 0014 is already
-- applied to production, so this is a new migration rather than an
-- edit to 0014 in place; post_stats has 0 rows in production (nothing
-- has ever written to it — the capture routine this table is for
-- hadn't been built yet), so adding the two NOT NULL columns below
-- needs no backfill.
DROP INDEX IF EXISTS "post_stats_target_captured_on_unique";--> statement-breakpoint
ALTER TABLE "post_stats" ADD COLUMN "milestone" text NOT NULL;--> statement-breakpoint
ALTER TABLE "post_stats" ADD COLUMN "age_days" integer NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "post_stats_target_milestone_unique" ON "post_stats" USING btree ("publish_target_id","milestone");