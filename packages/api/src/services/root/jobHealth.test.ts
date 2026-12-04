import { expect, test } from "bun:test";
import type { RootJobRunSummaryResponse } from "@tearleads/validators/response";
import { jobHealth } from "./jobs";

function run(
  status: RootJobRunSummaryResponse["status"],
  startedAt: string,
  scheduledAt = startedAt,
): RootJobRunSummaryResponse {
  return {
    durationMs: null,
    error: null,
    failedSteps: [],
    finishedAt: null,
    id: "11111111-1111-4111-8111-111111111111",
    jobId: "storage-maintenance",
    scheduledAt,
    startedAt,
    status,
  };
}

const dueBy = new Date("2026-12-04T12:00:00.000Z");

test.each([
  [null, "neverRun"],
  // Nothing started for the firing that is due, whatever the last run did.
  [run("succeeded", "2026-12-04T11:00:02.000Z"), "late"],
  [run("running", "2026-12-04T11:00:02.000Z"), "late"],
  [run("succeeded", "2026-12-04T12:00:02.000Z"), "healthy"],
  [run("running", "2026-12-04T12:00:02.000Z"), "running"],
  [run("failed", "2026-12-04T12:00:02.000Z"), "failing"],
  [run("abandoned", "2026-12-04T12:00:02.000Z"), "failing"],
  // Dispatched just before the firing it ran for.
  [
    run("succeeded", "2026-12-04T11:59:59.900Z", "2026-12-04T12:00:00.000Z"),
    "healthy",
  ],
] as const)("%o is %s", (lastRun, health) => {
  expect(jobHealth(lastRun, dueBy)).toBe(health);
});

test("a schedule with no past firing cannot be late", () => {
  expect(jobHealth(run("succeeded", "2026-12-04T11:00:02.000Z"), null)).toBe(
    "healthy",
  );
});
