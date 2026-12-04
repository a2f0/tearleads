import type { JobStep } from "../jobs/runJob";

/**
 * The storage job's steps, in the order they run. Blob garbage collection
 * comes first: the sweep of expired rotation baseline stages may run for its
 * whole time budget, and what ran every hour before it must not wait behind
 * it. Job run retention is last and cheapest. Each is its own step, so a
 * failure of one never skips another.
 */
export function storageMaintenanceSteps(run: {
  readonly blobGarbageCollection: () => Promise<unknown>;
  readonly documentBaselineStageCleanup: () => Promise<unknown>;
  readonly jobRunRetention: () => Promise<unknown>;
}): readonly JobStep[] {
  return [
    {
      name: "blobGarbageCollection",
      operation: "blob.maintenance",
      run: run.blobGarbageCollection,
    },
    {
      name: "documentBaselineStageCleanup",
      operation: "document.maintenance",
      run: run.documentBaselineStageCleanup,
    },
    {
      name: "jobRunRetention",
      operation: "jobs.retention",
      run: run.jobRunRetention,
    },
  ];
}
