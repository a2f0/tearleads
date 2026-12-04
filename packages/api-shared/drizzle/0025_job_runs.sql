-- Records each scheduled job invocation (Cron trigger) and the steps, counts,
-- errors, and console output it produced, for the root console's job history.
-- New table only; existing data is untouched.
CREATE TABLE "job_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" text NOT NULL,
	"status" text NOT NULL,
	"scheduled_at" timestamp NOT NULL,
	"started_at" timestamp NOT NULL,
	"finished_at" timestamp,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"output" jsonb,
	"error" text
);
--> statement-breakpoint
CREATE INDEX "job_runs_job_started_at_id_idx" ON "job_runs" USING btree ("job_id","started_at","id");--> statement-breakpoint
CREATE INDEX "job_runs_job_status_started_at_idx" ON "job_runs" USING btree ("job_id","status","started_at");--> statement-breakpoint
CREATE INDEX "job_runs_started_at_idx" ON "job_runs" USING btree ("started_at");