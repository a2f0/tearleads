import { reportBackgroundFailure } from "../diagnostics/reportBackgroundFailure";
import { flushApiDiagnostics } from "../diagnostics/sentry";
import { type ScheduledJobId, scheduledJobForCron } from "../jobs/catalog";
import { type JobStep, runScheduledJob } from "../jobs/runJob";
import { billingMaintenancePhases } from "../services/billing/billingMaintenance";
import { runBlobMaintenance } from "../services/blobs/blobMaintenance";
import { runDocumentBaselineStageMaintenance } from "../services/documents/documentBaselineStages";
import { jobRunStore, runJobRunRetention } from "../services/jobs/jobRuns";
import {
  type ApiServiceRuntime,
  getDefaultApiServiceRuntime,
} from "../services/runtime";
import { withHealthcheck } from "./healthchecks";
import { storageMaintenanceSteps } from "./maintenancePhases";

const blobGcHealthcheckUrlEnvKey = "BLOB_GC_HEALTHCHECK_URL";

/**
 * The Worker's secrets (Wrangler mirrors them into `process.env`), kept out
 * of what a run records: its output, its step errors, and its error. Root
 * operators read runs; they never need these. A test holds this to every
 * secret `scripts/deployApi.sh` uploads.
 */
export const RECORDED_RUN_SECRET_ENV_KEYS = [
  blobGcHealthcheckUrlEnvKey,
  "BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY",
  "DATABASE_URL",
  "DOCUMENT_SYNC_CURSOR_HMAC_KEY",
  "POSTGRES_PASSWORD",
  "POSTGRES_URL",
  "REVENUECAT_V2_SECRET_KEY",
  "REVENUECAT_WEBHOOK_AUTH_HEADER",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "TWO_FACTOR_SECRET_KEY",
] as const;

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
      documentBaselineStageCleanup: () =>
        runDocumentBaselineStageMaintenance(runtime),
      jobRunRetention: () => runJobRunRetention(runtime),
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
      redact: RECORDED_RUN_SECRET_ENV_KEYS.map((key) => process.env[key]),
      report: reportBackgroundFailure,
      scheduledAt: new Date(scheduledTime),
      steps: () => buildSteps(runtime),
      store: jobRunStore(runtime),
    });
  } finally {
    await flushApiDiagnostics();
  }
}
