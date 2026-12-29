import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { SCHEDULED_JOBS, scheduledJobForCron } from "../jobs/catalog";
import { parseCron } from "../jobs/cron";
import {
  storageMaintenanceSteps,
  transparencyWitnessingSteps,
} from "./maintenancePhases";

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
      expiredCarriedRekeyStages: idle,
      jobRunRetention: idle,
    }).map((step) => step.name),
  ).toEqual(
    SCHEDULED_JOBS.find((job) => job.id === "storage-maintenance")?.steps.map(
      (step) => step.name,
    ) ?? [],
  );
  expect(
    transparencyWitnessingSteps({
      sequenceAndSign: idle,
      witnessCheckpoints: idle,
    }).map((step) => step.name),
  ).toEqual(
    SCHEDULED_JOBS.find(
      (job) => job.id === "transparency-witnessing",
    )?.steps.map((step) => step.name) ?? [],
  );
});
