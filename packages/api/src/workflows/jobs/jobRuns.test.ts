import { expect, test } from "bun:test";
import { type DatabaseTransaction, db } from "@tearleads/api-shared/postgres";
import { jobRuns } from "@tearleads/api-shared/schema";
import { asc, eq } from "drizzle-orm";
import { createJobRunStore, pruneJobRuns } from "./jobRuns";

class Rollback extends Error {}

/** Runs `work` in a transaction rolled back after, so no row outlives it. */
async function rolledBack(work: (tx: DatabaseTransaction) => Promise<void>) {
  await db
    .transaction(async (tx) => {
      await work(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2041-06-01T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

test("a run is recorded as running, then with its steps and output", async () => {
  await rolledBack(async (tx) => {
    const store = createJobRunStore(tx);
    const runId = await store.start({
      jobId: "storage-maintenance",
      scheduledAt: new Date("2041-06-01T12:00:00.000Z"),
      startedAt: new Date("2041-06-01T12:00:01.000Z"),
    });
    const [running] = await tx
      .select()
      .from(jobRuns)
      .where(eq(jobRuns.id, runId));
    expect(running).toMatchObject({
      finishedAt: null,
      output: null,
      status: "running",
      steps: [],
    });
    const steps = [
      {
        counts: { deleted: 2 },
        durationMs: 40,
        error: null,
        failedItems: 0,
        name: "jobRunRetention",
        startedAt: "2041-06-01T12:00:01.000Z",
        status: "succeeded" as const,
      },
    ];
    const output = {
      lines: [
        {
          at: "2041-06-01T12:00:01.010Z",
          level: "log" as const,
          step: "jobRunRetention",
          text: "pruned",
        },
      ],
      omittedLines: 0,
    };
    await store.finish(runId, {
      error: null,
      finishedAt: new Date("2041-06-01T12:00:02.000Z"),
      output,
      status: "succeeded",
      steps,
    });
    const [finished] = await tx
      .select()
      .from(jobRuns)
      .where(eq(jobRuns.id, runId));
    expect(finished).toMatchObject({
      error: null,
      finishedAt: new Date("2041-06-01T12:00:02.000Z"),
      output,
      status: "succeeded",
      steps,
    });
    // An ended run is never rewritten.
    await store.finish(runId, {
      error: "late",
      finishedAt: new Date("2041-06-01T13:00:00.000Z"),
      output: { lines: [], omittedLines: 0 },
      status: "failed",
      steps: [],
    });
    const [again] = await tx
      .select({ status: jobRuns.status })
      .from(jobRuns)
      .where(eq(jobRuns.id, runId));
    expect(again?.status).toBe("succeeded");
  });
});

test("retention keeps recent runs and failures longer than successes", async () => {
  await rolledBack(async (tx) => {
    const run = (status: "running" | "succeeded" | "failed", age: number) => ({
      jobId: "billing-maintenance",
      scheduledAt: daysAgo(age),
      startedAt: daysAgo(age),
      status,
    });
    await tx.delete(jobRuns);
    await tx
      .insert(jobRuns)
      .values([
        run("succeeded", 1),
        run("succeeded", 8),
        run("failed", 8),
        run("running", 8),
        run("failed", 31),
        run("running", 31),
      ]);
    expect(await pruneJobRuns(tx, NOW)).toEqual({
      deleted: 3,
      remaining: false,
    });
    const kept = await tx
      .select({ startedAt: jobRuns.startedAt, status: jobRuns.status })
      .from(jobRuns)
      .orderBy(asc(jobRuns.startedAt), asc(jobRuns.status));
    expect(kept).toEqual([
      { startedAt: daysAgo(8), status: "failed" },
      { startedAt: daysAgo(8), status: "running" },
      { startedAt: daysAgo(1), status: "succeeded" },
    ]);
  });
});
