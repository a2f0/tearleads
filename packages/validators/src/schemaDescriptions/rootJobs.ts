import { describeSchema } from "../jsonSchemaAnnotations";
import {
  RootJobResponseSchema,
  RootJobRunOutputLineResponseSchema,
  RootJobRunResponseSchema,
  RootJobRunStepResultResponseSchema,
  RootJobRunSummaryResponseSchema,
  RootJobRunsResponseSchema,
  RootJobScheduleResponseSchema,
  RootJobStepResponseSchema,
  RootJobsResponseSchema,
} from "../response";

const runFields = {
  durationMs: "Milliseconds from start to end; null until the run ends.",
  error: "Why the run failed, when it did.",
  failedSteps: "Names of the steps that threw or counted failed items.",
  finishedAt: "When the run ended; null while it runs, or when it never ended.",
  id: "The run's id; it anchors the next page's cursor.",
  scheduledAt: "The Cron time the platform invoked the run for.",
  status:
    "running, succeeded, failed, or abandoned: still recorded as running long after any invocation could have ended.",
} as const;

describeSchema(
  RootJobStepResponseSchema,
  "One step of a scheduled job, in the order the job runs it.",
  { name: "The step's key in a run's record." },
);

describeSchema(
  RootJobScheduleResponseSchema,
  "When a scheduled job runs. Schedules are fixed in the API's code and Cron triggers, and evaluated in UTC.",
  {
    cron: "Five-field cron expression.",
    description: "The schedule in words.",
    nextRunAt: "The next firing after the response was generated, or null.",
    previousRunAt:
      "The latest firing at or before the response was generated, or null.",
  },
);

describeSchema(
  RootJobRunSummaryResponseSchema,
  "One recorded run of a scheduled job, without its steps or output.",
  runFields,
);

describeSchema(
  RootJobResponseSchema,
  "A scheduled job with its schedule, steps, latest run, and health.",
  {
    health:
      "late when a due firing has no run, failing when the latest run failed or was abandoned, running while it runs, healthy when it succeeded, neverRun when none is recorded.",
    lastFailedAt: "When the latest failed or abandoned run started, or null.",
    lastRun: "The most recently started run, or null when none is recorded.",
    lastSucceededAt: "When the latest successful run started, or null.",
  },
);

describeSchema(RootJobsResponseSchema, "Every scheduled job the API runs.", {
  generatedAt: "When the server read the jobs and computed their health.",
});

describeSchema(
  RootJobRunsResponseSchema,
  "A page of a scheduled job's runs, newest first.",
  { nextCursor: "Opaque cursor for the next page, or null at the end." },
);

describeSchema(
  RootJobRunStepResultResponseSchema,
  "What one step of a run did.",
  {
    counts: "Every number in the step's summary, keyed by its dotted path.",
    error: "What the step threw, or null.",
    failedItems: "Items the step's summary counted as failed.",
    label: "The catalog's label for the step, or its name for a retired step.",
  },
);

describeSchema(
  RootJobRunOutputLineResponseSchema,
  "One console line a run's step wrote.",
  { step: "The step that wrote the line, or null outside every step." },
);

describeSchema(
  RootJobRunResponseSchema,
  "One recorded run of a scheduled job with each step's result and its captured console output.",
  {
    ...runFields,
    output:
      "Console lines the steps wrote, capped per run; omittedLines counts those dropped at the cap.",
  },
);
