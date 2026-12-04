import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { SCHEDULED_JOBS, scheduledJobForCron } from "../jobs/catalog";
import { parseCron } from "../jobs/cron";
import { RECORDED_RUN_SECRET_ENV_KEYS } from "./maintenance";
import { storageMaintenanceSteps } from "./maintenancePhases";

async function registeredCrons(): Promise<readonly string[]> {
  const text = await readFile(
    new URL("../../wrangler.jsonc", import.meta.url),
    "utf8",
  );
  const config = Bun.JSONC.parse(text) as {
    readonly triggers?: { readonly crons?: readonly string[] };
  };
  return config.triggers?.crons ?? [];
}

test("every Cron trigger runs exactly one catalog job, and every job has a trigger", async () => {
  const crons = await registeredCrons();
  expect([...crons].sort()).toEqual(
    SCHEDULED_JOBS.map((job) => job.cron).sort(),
  );
  for (const cron of crons) {
    expect(scheduledJobForCron(cron)).toBeDefined();
    // The root console computes next runs from the same expression.
    expect(() => parseCron(cron)).not.toThrow();
  }
  expect(new Set(SCHEDULED_JOBS.map((job) => job.id)).size).toBe(
    SCHEDULED_JOBS.length,
  );
});

test("the storage job's steps are the ones the catalog lists, in order", () => {
  const idle = async () => ({});
  expect(
    storageMaintenanceSteps({
      blobGarbageCollection: idle,
      documentBaselineStageCleanup: idle,
      jobRunRetention: idle,
    }).map((step) => step.name),
  ).toEqual(
    SCHEDULED_JOBS.find((job) => job.id === "storage-maintenance")?.steps.map(
      (step) => step.name,
    ) ?? [],
  );
});

/** Uploaded with the secrets, but public or plain configuration. */
const UPLOADED_NON_SECRETS = new Set([
  "API_SENTRY_DSN",
  "BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID",
  "REVENUECAT_ALLOW_SANDBOX_EVENTS",
  "REVENUECAT_PROJECT_ID",
  "REVENUECAT_STRIPE_PUBLIC_API_KEY",
  "STRIPE_SYNC_SOLO_PRICE_ID",
  "STRIPE_SYNC_TEAM_10_PRICE_ID",
  "STRIPE_SYNC_TEAM_5_PRICE_ID",
]);

test("every secret the deploy uploads to the Worker is kept out of recorded runs", async () => {
  const script = await readFile(
    new URL("../../scripts/deployApi.sh", import.meta.url),
    "utf8",
  );
  // The jq program that writes the secrets file `wrangler secret bulk` reads.
  const start = script.indexOf("jq -n");
  const end = script.indexOf('>"$SECRETS_FILE"', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const uploaded = new Set(
    // Shell variables (`$CONNECTION_DIR`) are paths, not uploaded names.
    script
      .slice(start, end)
      .match(/(?<![$\w])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/gu),
  );
  expect(uploaded.has("STRIPE_SECRET_KEY")).toBe(true);
  const redacted = new Set<string>(RECORDED_RUN_SECRET_ENV_KEYS);
  const unclassified = [...uploaded].filter(
    (name) => !redacted.has(name) && !UPLOADED_NON_SECRETS.has(name),
  );
  expect(unclassified).toEqual([]);
});
