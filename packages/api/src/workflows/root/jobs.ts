import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import { jobRuns } from "@tearleads/api-shared/schema";
import type { RootJobRunFilter } from "@tearleads/validators/response";
import { and, desc, eq, gte, lt, or, type SQL } from "drizzle-orm";

const summarySelection = {
  id: jobRuns.id,
  jobId: jobRuns.jobId,
  status: jobRuns.status,
  scheduledAt: jobRuns.scheduledAt,
  startedAt: jobRuns.startedAt,
  finishedAt: jobRuns.finishedAt,
  steps: jobRuns.steps,
  error: jobRuns.error,
};

/** A stored run without its output. */
export interface JobRunRow {
  readonly id: string;
  readonly jobId: string;
  readonly status: (typeof jobRuns.$inferSelect)["status"];
  readonly scheduledAt: Date;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
  readonly steps: (typeof jobRuns.$inferSelect)["steps"];
  readonly error: string | null;
}

export interface JobRunDetailRow extends JobRunRow {
  readonly output: (typeof jobRuns.$inferSelect)["output"];
}

/** A run recorded as running that started before `abandonedBefore`. */
function abandoned(abandonedBefore: Date): SQL | undefined {
  return and(
    eq(jobRuns.status, "running"),
    lt(jobRuns.startedAt, abandonedBefore),
  );
}

function statusCondition(
  filter: RootJobRunFilter | undefined,
  abandonedBefore: Date,
): SQL | undefined {
  if (filter === undefined) return undefined;
  if (filter === "succeeded") return eq(jobRuns.status, "succeeded");
  if (filter === "running") {
    return and(
      eq(jobRuns.status, "running"),
      gte(jobRuns.startedAt, abandonedBefore),
    );
  }
  return or(eq(jobRuns.status, "failed"), abandoned(abandonedBefore));
}

async function latestStart(
  executor: DatabaseSession,
  where: SQL | undefined,
): Promise<Date | null> {
  const [row] = await executor
    .select({ startedAt: jobRuns.startedAt })
    .from(jobRuns)
    .where(where)
    .orderBy(desc(jobRuns.startedAt))
    .limit(1);
  return row?.startedAt ?? null;
}

function latest(...dates: readonly (Date | null)[]): Date | null {
  return dates.reduce<Date | null>(
    (newest, date) =>
      date !== null && (newest === null || date > newest) ? date : newest,
    null,
  );
}

export interface JobRunMarks {
  readonly lastRun: JobRunRow | null;
  readonly lastSucceededAt: Date | null;
  readonly lastFailedAt: Date | null;
}

/**
 * Each job's latest run and when it last succeeded and failed (abandoned
 * runs count as failures), read from one snapshot. Every lookup is a single
 * descent of a `job_runs` index.
 */
export async function loadJobRunMarks(
  db: ApiDatabase,
  jobIds: readonly string[],
  abandonedBefore: Date,
): Promise<ReadonlyMap<string, JobRunMarks>> {
  return db.transaction(
    async (tx) => {
      const marks = new Map<string, JobRunMarks>();
      for (const jobId of jobIds) {
        const forJob = eq(jobRuns.jobId, jobId);
        const [lastRun] = await tx
          .select(summarySelection)
          .from(jobRuns)
          .where(forJob)
          .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
          .limit(1);
        marks.set(jobId, {
          lastRun: lastRun ?? null,
          lastSucceededAt: await latestStart(
            tx,
            and(forJob, eq(jobRuns.status, "succeeded")),
          ),
          lastFailedAt: latest(
            await latestStart(tx, and(forJob, eq(jobRuns.status, "failed"))),
            await latestStart(tx, and(forJob, abandoned(abandonedBefore))),
          ),
        });
      }
      return marks;
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

// Keyset pagination on (started_at desc, id desc). The cursor row's start is
// read inside the query so the comparison keeps native precision.
function afterRun(
  executor: DatabaseSession,
  afterId: string | undefined,
): SQL | undefined {
  if (afterId === undefined) return undefined;
  const anchor = executor
    .select({ startedAt: jobRuns.startedAt })
    .from(jobRuns)
    .where(eq(jobRuns.id, afterId));
  return or(
    lt(jobRuns.startedAt, anchor),
    and(eq(jobRuns.startedAt, anchor), lt(jobRuns.id, afterId)),
  );
}

/**
 * A job's runs, newest first, optionally only those with one status. Null
 * when the cursor's run is gone (retention deleted it between pages): with no
 * anchor the page would come back empty and the history would look complete.
 */
export async function listJobRunsPage(
  executor: DatabaseSession,
  input: {
    readonly jobId: string;
    readonly status: RootJobRunFilter | undefined;
    readonly abandonedBefore: Date;
    readonly afterId: string | undefined;
    readonly limit: number;
  },
): Promise<{ runs: JobRunRow[]; nextAfterId: string | null } | null> {
  const rows = await executor
    .select(summarySelection)
    .from(jobRuns)
    .where(
      and(
        eq(jobRuns.jobId, input.jobId),
        statusCondition(input.status, input.abandonedBefore),
        afterRun(executor, input.afterId),
      ),
    )
    .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
    .limit(input.limit + 1);
  // Only an empty page can hide a missing anchor, so only it pays the lookup.
  if (
    rows.length === 0 &&
    input.afterId !== undefined &&
    (await getJobRun(executor, input.jobId, input.afterId)) === null
  ) {
    return null;
  }
  const runs = rows.slice(0, input.limit);
  return {
    runs,
    nextAfterId: rows.length > input.limit ? (runs.at(-1)?.id ?? null) : null,
  };
}

/** One run of one job with its output, or null when the job has no such run. */
export async function getJobRun(
  executor: DatabaseSession,
  jobId: string,
  runId: string,
): Promise<JobRunDetailRow | null> {
  const [row] = await executor
    .select({ ...summarySelection, output: jobRuns.output })
    .from(jobRuns)
    .where(and(eq(jobRuns.id, runId), eq(jobRuns.jobId, jobId)))
    .limit(1);
  return row ?? null;
}
