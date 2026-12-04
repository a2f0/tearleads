import type { RootJobRunsQuery } from "@tearleads/validators/operation";
import type {
  RootJobHealth,
  RootJobResponse,
  RootJobRunResponse,
  RootJobRunStatus,
  RootJobRunSummaryResponse,
  RootJobRunsResponse,
  RootJobsResponse,
} from "@tearleads/validators/response";
import {
  findScheduledJob,
  JOB_LATE_GRACE_MS,
  JOB_RUN_ABANDONED_AFTER_MS,
  SCHEDULED_JOBS,
  type ScheduledJob,
} from "../../jobs/catalog";
import {
  describeCron,
  nextCronTime,
  parseCron,
  previousCronTime,
} from "../../jobs/cron";
import {
  getJobRun,
  type JobRunMarks,
  type JobRunRow,
  listJobRunsPage,
  loadJobRunMarks,
} from "../../workflows/root/jobs";
import type { ApiServiceRuntime } from "../runtime";
import { nextCursor, pageInput, RootOrganizationError } from "./organizations";

export class RootJobsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404,
  ) {
    super(message);
  }
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

function abandonedBefore(now: Date): Date {
  return new Date(now.getTime() - JOB_RUN_ABANDONED_AFTER_MS);
}

/** A run still recorded as running past any invocation's end is abandoned. */
function runStatus(run: JobRunRow, now: Date): RootJobRunStatus {
  if (run.status !== "running") return run.status;
  return run.startedAt < abandonedBefore(now) ? "abandoned" : "running";
}

function toSummary(run: JobRunRow, now: Date): RootJobRunSummaryResponse {
  const status = runStatus(run, now);
  return {
    durationMs:
      run.finishedAt === null
        ? null
        : Math.max(0, run.finishedAt.getTime() - run.startedAt.getTime()),
    error:
      status === "abandoned"
        ? (run.error ??
          "The run never finished; the platform likely stopped it.")
        : run.error,
    failedSteps: run.steps
      .filter((step) => step.status === "failed")
      .map((step) => step.name),
    finishedAt: iso(run.finishedAt),
    id: run.id,
    jobId: run.jobId,
    scheduledAt: run.scheduledAt.toISOString(),
    startedAt: run.startedAt.toISOString(),
    status,
  };
}

/**
 * Late outranks everything: a job with no run for a firing that is past its
 * grace is not running at all. Otherwise the latest run decides. A run counts
 * for the firing it was scheduled for, so one the platform dispatched a moment
 * early, or that started on a clock a little behind, is not late.
 */
export function jobHealth(
  lastRun: RootJobRunSummaryResponse | null,
  dueBy: Date | null,
): RootJobHealth {
  if (lastRun === null) return "neverRun";
  const ranFor = Math.max(
    Date.parse(lastRun.startedAt),
    Date.parse(lastRun.scheduledAt),
  );
  if (dueBy !== null && ranFor < dueBy.getTime()) return "late";
  if (lastRun.status === "running") return "running";
  return lastRun.status === "succeeded" ? "healthy" : "failing";
}

function toJob(
  job: ScheduledJob,
  marks: JobRunMarks | undefined,
  now: Date,
): RootJobResponse {
  const schedule = parseCron(job.cron);
  const lastRun = marks?.lastRun ? toSummary(marks.lastRun, now) : null;
  const dueBy = previousCronTime(
    schedule,
    new Date(now.getTime() - JOB_LATE_GRACE_MS),
  );
  return {
    description: job.description,
    health: jobHealth(lastRun, dueBy),
    id: job.id,
    lastFailedAt: iso(marks?.lastFailedAt ?? null),
    lastRun,
    lastSucceededAt: iso(marks?.lastSucceededAt ?? null),
    name: job.name,
    schedule: {
      cron: job.cron,
      description: describeCron(schedule),
      nextRunAt: iso(nextCronTime(schedule, now)),
      previousRunAt: iso(previousCronTime(schedule, now)),
      timezone: "UTC",
    },
    steps: job.steps.map(({ description, label, name }) => ({
      description,
      label,
      name,
    })),
  };
}

export async function listRootJobs(
  runtime: ApiServiceRuntime,
  now: Date = new Date(),
): Promise<RootJobsResponse> {
  const marks = await loadJobRunMarks(
    runtime.db,
    SCHEDULED_JOBS.map((job) => job.id),
    abandonedBefore(now),
  );
  return {
    generatedAt: now.toISOString(),
    jobs: SCHEDULED_JOBS.map((job) => toJob(job, marks.get(job.id), now)),
  };
}

function requireJob(jobId: string): ScheduledJob {
  const job = findScheduledJob(jobId);
  if (job === undefined) throw new RootJobsError("Job not found", 404);
  return job;
}

/**
 * Cursors are scoped to one job and status filter, so a cursor from another
 * listing is refused instead of positioning this one.
 */
export async function listRootJobRuns(
  runtime: ApiServiceRuntime,
  jobId: string,
  query: RootJobRunsQuery,
  now: Date = new Date(),
): Promise<RootJobRunsResponse> {
  requireJob(jobId);
  const scope = `jobRuns:${jobId}:${query.status ?? "all"}`;
  let page: ReturnType<typeof pageInput>;
  try {
    page = pageInput(query, scope);
  } catch (error) {
    if (error instanceof RootOrganizationError) {
      throw new RootJobsError(error.message, 400);
    }
    throw error;
  }
  const result = await listJobRunsPage(runtime.db, {
    ...page,
    abandonedBefore: abandonedBefore(now),
    jobId,
    status: query.status,
  });
  if (result === null) {
    throw new RootJobsError(
      "The run this page continued from has since been deleted; reload the run history.",
      400,
    );
  }
  return {
    nextCursor: nextCursor(result.nextAfterId, scope),
    runs: result.runs.map((run) => toSummary(run, now)),
  };
}

export async function getRootJobRun(
  runtime: ApiServiceRuntime,
  jobId: string,
  runId: string,
  now: Date = new Date(),
): Promise<RootJobRunResponse> {
  const job = requireJob(jobId);
  const run = await getJobRun(runtime.db, jobId, runId);
  if (run === null) throw new RootJobsError("Job run not found", 404);
  const labels = new Map(job.steps.map((step) => [step.name, step.label]));
  return {
    ...toSummary(run, now),
    output: {
      lines: [...(run.output?.lines ?? [])],
      omittedLines: run.output?.omittedLines ?? 0,
    },
    steps: run.steps.map((step) => ({
      ...step,
      counts: { ...step.counts },
      label: labels.get(step.name) ?? step.name,
    })),
  };
}
