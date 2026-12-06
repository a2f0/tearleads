import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * A run's stored status. A run is written `running` when it starts and moves
 * to `succeeded` or `failed` when it ends; one that never ends (the Worker was
 * stopped mid-run) stays `running`, and readers report it as abandoned once it
 * is older than any invocation can last.
 */
export type JobRunStatus = "running" | "succeeded" | "failed";

/** The levels a captured console line can carry. */
export type JobRunOutputLevel = "debug" | "error" | "info" | "log" | "warn";

/** One step of a run, in the order it ran. */
export interface JobRunStepRecord {
  readonly name: string;
  readonly status: "succeeded" | "failed";
  readonly startedAt: string;
  readonly durationMs: number;
  /** Every number in the step's summary, keyed by its dotted path. */
  readonly counts: Readonly<Record<string, number>>;
  /** Items the step counted under a `failed` key, at any depth. */
  readonly failedItems: number;
  /** What the step threw, when it threw. */
  readonly error: { readonly name: string; readonly message: string } | null;
}

/** One console line written while a step ran. */
export interface JobRunOutputLine {
  readonly at: string;
  readonly level: JobRunOutputLevel;
  /** The step that wrote it; null for a line written outside every step. */
  readonly step: string | null;
  readonly text: string;
}

export interface JobRunOutputRecord {
  readonly lines: readonly JobRunOutputLine[];
  /** Lines dropped once the run's output reached its cap. */
  readonly omittedLines: number;
}

/**
 * One invocation of a scheduled job: a Cron trigger and the steps it ran.
 *
 * Jobs and their schedules are defined in the API's code (`src/jobs/catalog.ts`)
 * and in `wrangler.jsonc`, not here; a row records only what one invocation
 * did. The row is inserted as `running` before the first step and updated once
 * every step has finished, so an invocation the platform cut off still leaves
 * a row behind. Recording never stops a job from running: a run whose row
 * cannot be written still runs, unrecorded. The hourly storage job prunes old
 * rows (`job_runs_started_at_idx`).
 *
 * Columns:
 * - `id`: Run id. The root console reads one run by it and pages a job's
 *   history newest first by `(startedAt, id)`.
 * - `jobId`: The catalog id of the job, such as `billing-maintenance`.
 * - `status`: `running`, `succeeded`, or `failed` (see `JobRunStatus`).
 * - `scheduledAt`: The Cron time the platform invoked the run for.
 * - `startedAt` / `finishedAt`: When the run started and ended; `finishedAt`
 *   is null while it runs, or when it never ended.
 * - `steps`: Each step's status, duration, counts, and error, in run order.
 * - `output`: Console lines the steps wrote, capped per run.
 * - `error`: Why the run failed, when it did.
 *
 * Indexes:
 * - `job_runs_job_started_at_id_idx` backs a job's newest-first history and
 *   its latest run.
 * - `job_runs_job_status_started_at_idx` backs a job's history filtered to
 *   one status and its latest success or failure.
 * - `job_runs_started_at_idx` backs retention.
 */
export const jobRuns = pgTable(
  "job_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    jobId: text("job_id").notNull(),
    status: text("status").$type<JobRunStatus>().notNull(),
    scheduledAt: timestamp("scheduled_at").notNull(),
    startedAt: timestamp("started_at").notNull(),
    finishedAt: timestamp("finished_at"),
    steps: jsonb("steps")
      .$type<readonly JobRunStepRecord[]>()
      .notNull()
      .default([]),
    output: jsonb("output").$type<JobRunOutputRecord>(),
    error: text("error"),
  },
  (table) => [
    index("job_runs_job_started_at_id_idx").on(
      table.jobId,
      table.startedAt,
      table.id,
    ),
    index("job_runs_job_status_started_at_idx").on(
      table.jobId,
      table.status,
      table.startedAt,
    ),
    index("job_runs_started_at_idx").on(table.startedAt),
  ],
);
