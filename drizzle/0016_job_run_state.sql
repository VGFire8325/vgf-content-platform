CREATE TABLE IF NOT EXISTS "job_run_state" (
	"job_name" text PRIMARY KEY NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_succeeded_at" timestamp with time zone,
	"last_summary" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
