import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { jobRuns } from "@tearleads/api-shared/schema";
import { and, eq, inArray, lt, or } from "drizzle-orm";
import { JOB_RUN_RETENTION_DAYS } from "../../jobs/catalog";
import type { JobRunStore } from "../../jobs/runJob";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Writes each run's start and end to `job_runs`. */
export function createJobRunStore(db: DatabaseSession): JobRunStore {
  return {
    async start({ jobId, scheduledAt, startedAt }) {
      const [row] = await db
        .insert(jobRuns)
        .values({ jobId, scheduledAt, startedAt, status: "running" })
        .returning({ id: jobRuns.id });
      if (!row) throw new Error("Inserting the job run returned no row");
      return row.id;
    },
    async finish(runId, { error, finishedAt, output, status, steps }) {
      await db
        .update(jobRuns)
        .set({ error, finishedAt, output, status, steps })
        // A run ends once: running, then succeeded or failed.
        .where(and(eq(jobRuns.id, runId), eq(jobRuns.status, "running")));
    },
  };
}

/** Rows deleted per statement, and statements per pass. */
const RETENTION_BATCH = 1_000;
const RETENTION_MAX_BATCHES = 10;

/**
 * Deletes successful runs older than their retention and every other run
 * (failed, or never finished) older than its longer one, oldest first, in
 * bounded batches. A pass that stops at its batch cap leaves the rest for
 * the next hour; the billing job adds about 1,440 rows a day.
 */
export async function pruneJobRuns(
  db: DatabaseSession,
  now: Date,
): Promise<{ readonly deleted: number; readonly remaining: boolean }> {
  const succeededBefore = new Date(
    now.getTime() - JOB_RUN_RETENTION_DAYS.succeeded * DAY_MS,
  );
  const otherBefore = new Date(
    now.getTime() - JOB_RUN_RETENTION_DAYS.other * DAY_MS,
  );
  const expired = or(
    lt(jobRuns.startedAt, otherBefore),
    and(
      eq(jobRuns.status, "succeeded"),
      lt(jobRuns.startedAt, succeededBefore),
    ),
  );
  let deleted = 0;
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    // Every expired row started before the shorter cutoff; the bound lets
    // `job_runs_started_at_idx` serve the scan.
    const victims = db
      .select({ id: jobRuns.id })
      .from(jobRuns)
      .where(and(lt(jobRuns.startedAt, succeededBefore), expired))
      .orderBy(jobRuns.startedAt)
      .limit(RETENTION_BATCH);
    const rows = await db
      .delete(jobRuns)
      .where(inArray(jobRuns.id, victims))
      .returning({ id: jobRuns.id });
    deleted += rows.length;
    if (rows.length < RETENTION_BATCH) {
      return { deleted, remaining: false };
    }
  }
  return { deleted, remaining: true };
}
