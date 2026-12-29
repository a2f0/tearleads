import { reportBackgroundFailure } from "../diagnostics/reportBackgroundFailure";
import { apiSecretValues } from "../diagnostics/secretRedaction";
import { flushApiDiagnostics } from "../diagnostics/sentry";
import { type ScheduledJobId, scheduledJobForCron } from "../jobs/catalog";
import { type JobStep, runScheduledJob } from "../jobs/runJob";
import { billingMaintenancePhases } from "../services/billing/billingMaintenance";
import { runBlobMaintenance } from "../services/blobs/blobMaintenance";
import { cleanupExpiredCarriedRekeyStages } from "../services/containers/carriedRekeyStages";
import { jobRunStore, runJobRunRetention } from "../services/jobs/jobRuns";
import {
  type ApiServiceRuntime,
  getDefaultApiServiceRuntime,
} from "../services/runtime";
import {
  runTransparencySequenceAndSignMaintenance,
  runTransparencyWitnessMaintenance,
} from "../services/transparency/maintenance";
import { withHealthcheck } from "./healthchecks";
import {
  storageMaintenanceSteps,
  transparencyWitnessingSteps,
} from "./maintenancePhases";

const blobGcHealthcheckUrlEnvKey = "BLOB_GC_HEALTHCHECK_URL";

/** Each catalog job's steps, built fresh for every run. */
const jobSteps: Record<
  ScheduledJobId,
  (runtime: ApiServiceRuntime) => Promise<readonly JobStep[]>
> = {
  // Billing maintenance probes once for every step's candidates.
  "billing-maintenance": (runtime) =>
    billingMaintenancePhases(runtime, reportBackgroundFailure),
  // Blob garbage collection runs with its Healthchecks pings.
  "storage-maintenance": async (runtime) =>
    storageMaintenanceSteps({
      blobGarbageCollection: () =>
        withHealthcheck(process.env[blobGcHealthcheckUrlEnvKey], () =>
          runBlobMaintenance(runtime, {
            dereferencedBlobs: {},
            expiredStages: {},
          }),
        ),
      expiredCarriedRekeyStages: () =>
        cleanupExpiredCarriedRekeyStages(runtime, {}),
      jobRunRetention: () => runJobRunRetention(runtime),
    }),
  "transparency-witnessing": async (runtime) =>
    transparencyWitnessingSteps({
      sequenceAndSign: () =>
        runTransparencySequenceAndSignMaintenance(
          runtime,
          reportBackgroundFailure,
        ),
      witnessCheckpoints: () =>
        runTransparencyWitnessMaintenance(runtime, reportBackgroundFailure),
    }),
};

/**
 * Runs and records the catalog job registered for `cron`. Rejects when any
 * step failed, so the Cron run is recorded as failed.
 */
export async function runScheduledMaintenance(
  cron: string,
  scheduledTime: number,
): Promise<void> {
  try {
    const job = scheduledJobForCron(cron);
    if (job === undefined) {
      throw new Error(`Unknown maintenance schedule: ${cron}`);
    }
    const runtime = getDefaultApiServiceRuntime();
    const buildSteps = jobSteps[job.id];
    await runScheduledJob({
      job,
      redact: apiSecretValues(),
      report: reportBackgroundFailure,
      scheduledAt: new Date(scheduledTime),
      steps: () => buildSteps(runtime),
      store: jobRunStore(runtime),
    });
  } finally {
    await flushApiDiagnostics();
  }
}
