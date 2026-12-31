import { z } from "zod";
import {
  arraySchema,
  loosePlainObject,
  nonEmptyStringSchema,
  plainRecordSchema,
  safeNonNegativeIntegerSchema,
} from "../../schema";

/**
 * A run's status as the root console reads it: `abandoned` is a run still
 * recorded as running long after any invocation could have ended.
 */
export const ROOT_JOB_RUN_STATUSES = [
  "running",
  "succeeded",
  "failed",
  "abandoned",
] as const;

export const RootJobRunStatusSchema = z.literal(ROOT_JOB_RUN_STATUSES);

export type RootJobRunStatus = z.infer<typeof RootJobRunStatusSchema>;

/** Which runs a job's history lists; every run when omitted. */
export const ROOT_JOB_RUN_FILTERS = ["running", "succeeded", "failed"] as const;

export const RootJobRunFilterSchema = z.literal(ROOT_JOB_RUN_FILTERS);

export type RootJobRunFilter = z.infer<typeof RootJobRunFilterSchema>;

/**
 * A job at a glance: `late` when no run appeared for a firing that is due,
 * `failing` when the latest run failed or was abandoned, `running` while it
 * runs, `healthy` when it succeeded, and `neverRun` when none is recorded.
 */
export const ROOT_JOB_HEALTH = [
  "healthy",
  "running",
  "failing",
  "late",
  "neverRun",
] as const;

export const RootJobHealthSchema = z.literal(ROOT_JOB_HEALTH);

export type RootJobHealth = z.infer<typeof RootJobHealthSchema>;

export const RootJobStepResponseSchema = loosePlainObject({
  /** The step's key in a run's record. */
  name: nonEmptyStringSchema,
  label: nonEmptyStringSchema,
  description: z.string(),
});

export type RootJobStepResponse = z.infer<typeof RootJobStepResponseSchema>;

export const RootJobScheduleResponseSchema = loosePlainObject({
  /** Five-field cron expression; schedules are evaluated in UTC. */
  cron: nonEmptyStringSchema,
  description: z.string(),
  timezone: z.literal("UTC"),
  /** The next firing after the response was generated; null if none comes. */
  nextRunAt: z.string().nullable(),
  /** The latest firing at or before the response was generated. */
  previousRunAt: z.string().nullable(),
});

export type RootJobScheduleResponse = z.infer<
  typeof RootJobScheduleResponseSchema
>;

const jobRunSummaryShape = {
  /** Server row id; it anchors the next page's cursor. */
  id: nonEmptyStringSchema,
  jobId: nonEmptyStringSchema,
  status: RootJobRunStatusSchema,
  /** The Cron time the platform invoked the run for. */
  scheduledAt: z.string(),
  startedAt: z.string(),
  /** Null while the run is running, or when it never ended. */
  finishedAt: z.string().nullable(),
  durationMs: safeNonNegativeIntegerSchema.nullable(),
  /** Names of the steps that threw or counted failed items. */
  failedSteps: arraySchema(nonEmptyStringSchema),
  /** Why the run failed, when it did. */
  error: z.string().nullable(),
};

export const RootJobRunSummaryResponseSchema =
  loosePlainObject(jobRunSummaryShape);

export type RootJobRunSummaryResponse = z.infer<
  typeof RootJobRunSummaryResponseSchema
>;

export const RootJobResponseSchema = loosePlainObject({
  id: nonEmptyStringSchema,
  name: nonEmptyStringSchema,
  description: z.string(),
  schedule: RootJobScheduleResponseSchema,
  steps: arraySchema(RootJobStepResponseSchema),
  health: RootJobHealthSchema,
  lastRun: RootJobRunSummaryResponseSchema.nullable(),
  lastSucceededAt: z.string().nullable(),
  /** When the latest failed or abandoned run started. */
  lastFailedAt: z.string().nullable(),
});

export type RootJobResponse = z.infer<typeof RootJobResponseSchema>;

export const RootJobsResponseSchema = loosePlainObject({
  generatedAt: z.string(),
  jobs: arraySchema(RootJobResponseSchema),
});

export type RootJobsResponse = z.infer<typeof RootJobsResponseSchema>;

export const RootJobRunsResponseSchema = loosePlainObject({
  runs: arraySchema(RootJobRunSummaryResponseSchema),
  /** Opaque cursor for the next page; null when the listing is exhausted. */
  nextCursor: z.string().nullable(),
});

export type RootJobRunsResponse = z.infer<typeof RootJobRunsResponseSchema>;

export const RootJobRunStepResultResponseSchema = loosePlainObject({
  name: nonEmptyStringSchema,
  /** The catalog's label for the step, or its name for a retired step. */
  label: nonEmptyStringSchema,
  status: z.literal(["succeeded", "failed"]),
  startedAt: z.string(),
  durationMs: safeNonNegativeIntegerSchema,
  /** Every number in the step's summary, keyed by its dotted path. */
  counts: plainRecordSchema(z.number()),
  failedItems: safeNonNegativeIntegerSchema,
  error: loosePlainObject({
    name: z.string(),
    message: z.string(),
  }).nullable(),
});

export type RootJobRunStepResultResponse = z.infer<
  typeof RootJobRunStepResultResponseSchema
>;

export const ROOT_JOB_OUTPUT_LEVELS = [
  "debug",
  "error",
  "info",
  "log",
  "warn",
] as const;

export const RootJobRunOutputLineResponseSchema = loosePlainObject({
  at: z.string(),
  level: z.literal(ROOT_JOB_OUTPUT_LEVELS),
  /** The step that wrote the line; null outside every step. */
  step: z.string().nullable(),
  text: z.string(),
});

export type RootJobRunOutputLineResponse = z.infer<
  typeof RootJobRunOutputLineResponseSchema
>;

export const RootJobRunResponseSchema = loosePlainObject({
  ...jobRunSummaryShape,
  steps: arraySchema(RootJobRunStepResultResponseSchema),
  output: loosePlainObject({
    lines: arraySchema(RootJobRunOutputLineResponseSchema),
    /** Lines dropped once the run's output reached its cap. */
    omittedLines: safeNonNegativeIntegerSchema,
  }),
});

export type RootJobRunResponse = z.infer<typeof RootJobRunResponseSchema>;
