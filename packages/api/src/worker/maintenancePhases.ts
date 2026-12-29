import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import type { JobStep } from "../jobs/runJob";

function jobStep(
  name: string,
  operation: ApiDiagnosticOperation,
  run: () => Promise<unknown>,
): JobStep {
  return { name, operation, run };
}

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
    jobStep(
      "blobGarbageCollection",
      "blob.maintenance",
      run.blobGarbageCollection,
    ),
    jobStep(
      "expiredCarriedRekeyStages",
      "container.stage-cleanup",
      run.expiredCarriedRekeyStages,
    ),
    jobStep("jobRunRetention", "jobs.retention", run.jobRunRetention),
  ];
}

/**
 * The transparency witnessing job's steps, in the order they run: sequence &
 * sign first (including crash recovery for unsigned frontiers), then submit
 * signed checkpoints to external C2SP witnesses. Each step is independent so a
 * failure of one never skips the other.
 */
export function transparencyWitnessingSteps(run: {
  readonly sequenceAndSign: () => Promise<unknown>;
  readonly witnessCheckpoints: () => Promise<unknown>;
}): readonly JobStep[] {
  return [
    jobStep("sequenceAndSign", "transparency.sequence", run.sequenceAndSign),
    jobStep(
      "witnessCheckpoints",
      "transparency.witness",
      run.witnessCheckpoints,
    ),
  ];
}
