import type {
  JobRunOutputRecord,
  JobRunStatus,
  JobRunStepRecord,
} from "@tearleads/api-shared/schema";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import type { ScheduledJob } from "./catalog";
import { JobOutput } from "./jobOutput";

export interface JobStep {
  readonly name: string;
  readonly operation: ApiDiagnosticOperation;
  readonly run: () => Promise<unknown>;
}

/** Where a run is recorded; the API writes `job_runs` through it. */
export interface JobRunStore {
  /** Records a run as started and returns its id. */
  start(input: {
    readonly jobId: string;
    readonly scheduledAt: Date;
    readonly startedAt: Date;
  }): Promise<string>;
  finish(
    runId: string,
    input: {
      readonly status: Exclude<JobRunStatus, "running">;
      readonly finishedAt: Date;
      readonly steps: readonly JobRunStepRecord[];
      readonly output: JobRunOutputRecord;
      readonly error: string | null;
    },
  ): Promise<void>;
}

type ReportFailure = (
  error: unknown,
  operation: ApiDiagnosticOperation,
) => void;

/** Raised after every step ran, so a Cron run records its failure. */
export class JobFailedError extends Error {
  constructor(readonly failedSteps: readonly string[]) {
    super(`Steps failed: ${failedSteps.join(", ")}`);
    this.name = "JobFailedError";
  }
}

/** Summaries count per-item failures under `failed`, at any depth. */
function countFailedItems(summary: unknown): number {
  if (typeof summary !== "object" || summary === null) {
    return 0;
  }
  let failed = 0;
  for (const [key, value] of Object.entries(summary)) {
    if (key === "failed" && typeof value === "number") {
      // Only a count adds: a stray NaN, negative, or fraction must not reach
      // the record, whose readers expect a non-negative integer.
      if (Number.isSafeInteger(value) && value > 0) failed += value;
    } else {
      failed += countFailedItems(value);
    }
  }
  return Math.min(failed, Number.MAX_SAFE_INTEGER);
}

/** At most this many counts are kept per step; summaries are small. */
const MAX_COUNTS = 50;
const MAX_ERROR_MESSAGE_CHARS = 1_000;

/**
 * Every finite number in a step's summary, keyed by its dotted path. Arrays
 * (lists of per-item failures) are skipped: the step's console output carries
 * those, and their counts sit beside them in the summary.
 */
export function summaryCounts(summary: unknown): Record<string, number> {
  const counts: Record<string, number> = {};
  const visit = (value: unknown, path: string) => {
    if (Object.keys(counts).length >= MAX_COUNTS) return;
    if (typeof value === "number" && Number.isFinite(value) && path) {
      counts[path] = value;
    } else if (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    ) {
      for (const [key, inner] of Object.entries(value)) {
        visit(inner, path ? `${path}.${key}` : key);
      }
    }
  };
  visit(summary, "");
  return counts;
}

/** A thrown value as stored, with the run's secrets kept out of it. */
function errorRecord(
  error: unknown,
  output: JobOutput,
): NonNullable<JobRunStepRecord["error"]> {
  const name = output.redact(error instanceof Error ? error.name : "Error");
  const message = output.redact(
    error instanceof Error ? error.message : String(error),
  );
  return {
    name,
    message:
      message.length > MAX_ERROR_MESSAGE_CHARS
        ? `${message.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`
        : message,
  };
}

async function runStep(
  step: JobStep,
  output: JobOutput,
  report: ReportFailure,
  now: () => Date,
): Promise<{ readonly record: JobRunStepRecord; readonly result: unknown }> {
  const startedAt = now();
  const attempt = await output.capture(step.name, async () => {
    try {
      return { ok: true as const, result: await step.run() };
    } catch (error) {
      // Logged inside the capture, so the stack is part of the step's output.
      console.error(`${step.name} failed:`, error);
      return { error, ok: false as const };
    }
  });
  const durationMs = Math.max(0, now().getTime() - startedAt.getTime());
  if (!attempt.ok) {
    report(attempt.error, step.operation);
    return {
      record: {
        counts: {},
        durationMs,
        error: errorRecord(attempt.error, output),
        failedItems: 0,
        name: step.name,
        startedAt: startedAt.toISOString(),
        status: "failed",
      },
      result: undefined,
    };
  }
  const failedItems = countFailedItems(attempt.result);
  return {
    record: {
      counts: summaryCounts(attempt.result),
      durationMs,
      error: null,
      failedItems,
      name: step.name,
      startedAt: startedAt.toISOString(),
      status: failedItems > 0 ? "failed" : "succeeded",
    },
    result: attempt.result,
  };
}

export interface RunScheduledJobInput {
  readonly job: Pick<ScheduledJob, "id">;
  /** The Cron time the platform invoked the run for. */
  readonly scheduledAt: Date;
  /** Builds the steps; it may read the database, and may throw. */
  readonly steps: () => Promise<readonly JobStep[]>;
  readonly store: JobRunStore;
  readonly report: ReportFailure;
  /** Secret values to keep out of the recorded output. */
  readonly redact?: readonly (string | undefined)[];
  readonly now?: () => Date;
}

/**
 * Runs a job's steps in order and records the run. Each step is independent,
 * so one failure never skips the rest; the run then rejects, so a Cron
 * invocation whose step threw or whose items failed is reported as failed.
 * Recording is best effort: a run whose row cannot be written still runs.
 */
export async function runScheduledJob(
  input: RunScheduledJobInput,
): Promise<Record<string, unknown>> {
  const now = input.now ?? (() => new Date());
  const output = new JobOutput({ now, redact: input.redact ?? [] });
  const runId = await input.store
    .start({
      jobId: input.job.id,
      scheduledAt: input.scheduledAt,
      startedAt: now(),
    })
    .catch((error: unknown) => {
      console.error("Recording the job run's start failed:", error);
      input.report(error, "jobs.record");
      return null;
    });
  const finish = async (
    finished: Omit<
      Parameters<JobRunStore["finish"]>[1],
      "finishedAt" | "output"
    >,
  ) => {
    if (runId === null) return;
    await input.store
      .finish(runId, { ...finished, finishedAt: now(), output: output.seal() })
      .catch((error: unknown) => {
        console.error("Recording the job run's end failed:", error);
        input.report(error, "jobs.record");
      });
  };

  let steps: readonly JobStep[];
  try {
    steps = await output.capture(null, input.steps);
  } catch (error) {
    await output.capture(null, async () =>
      console.error("Preparing the job's steps failed:", error),
    );
    // The Worker hands the rejection to `waitUntil`, which reaches only the
    // runtime's log; diagnostics hears of it here.
    input.report(error, "jobs.prepare");
    await finish({
      error: errorRecord(error, output).message,
      status: "failed",
      steps: [],
    });
    throw error;
  }

  const summary: Record<string, unknown> = {};
  const records: JobRunStepRecord[] = [];
  for (const step of steps) {
    const { record, result } = await runStep(step, output, input.report, now);
    records.push(record);
    if (record.error === null) summary[step.name] = result;
  }
  console.log(JSON.stringify(summary));
  const failed = records
    .filter((record) => record.status === "failed")
    .map((record) => record.name);
  const failure = failed.length > 0 ? new JobFailedError(failed) : null;
  await finish({
    error: failure?.message ?? null,
    status: failure ? "failed" : "succeeded",
    steps: records,
  });
  if (failure) throw failure;
  return summary;
}
