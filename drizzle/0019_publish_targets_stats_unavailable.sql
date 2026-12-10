ALTER TABLE "publish_targets" ADD COLUMN "stats_unavailable_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "publish_targets" ADD COLUMN "stats_unavailable_reason" text;