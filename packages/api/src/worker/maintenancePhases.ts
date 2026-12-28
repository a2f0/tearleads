import type { JobStep } from "../jobs/runJob";

/**
 * The storage job's steps, in the order they run. Blob garbage collection
 * runs first and job run retention runs last. Each is its own step, so a
 * failure of one never skips another.
 */
export function storageMaintenanceSteps(run: {
  readonly blobGarbageCollection: () => Promise<unknown>;
  readonly expiredCarriedRekeyStages: () => Promise<unknown>;
  readonly jobRunRetention: () => Promise<unknown>;
}): readonly JobStep[] {
  return [
    {
      name: "blobGarbageCollection",
      operation: "blob.maintenance",
      run: run.blobGarbageCollection,
    },
    {
      name: "expiredCarriedRekeyStages",
      operation: "container.stage-cleanup",
      run: run.expiredCarriedRekeyStages,
    },
    {
      name: "jobRunRetention",
      operation: "jobs.retention",
      run: run.jobRunRetention,
    },
  ];
}
