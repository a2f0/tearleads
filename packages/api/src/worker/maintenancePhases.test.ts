import { expect, spyOn, test } from "bun:test";
import { runScheduledJob } from "../jobs/runJob";
import { storageMaintenanceSteps } from "./maintenancePhases";

const unrecorded = {
  async start() {
    return "run";
  },
  async finish() {},
};

// The sweep of expired baseline stages may run for its whole time budget.
// Blob garbage collection ran every hour before the sweep existed, so it
// runs first, and no step keeps another from running.
test("the storage job collects blob garbage before it sweeps baseline stages", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  const ran: string[] = [];
  const steps = (failing?: string) =>
    storageMaintenanceSteps({
      blobGarbageCollection: async () => {
        ran.push("blobs");
        if (failing === "blobs") throw new Error("gc broke");
        return { failed: 0 };
      },
      documentBaselineStageCleanup: async () => {
        ran.push("stages");
        if (failing === "stages") throw new Error("sweep broke");
        return { failed: 0 };
      },
      jobRunRetention: async () => {
        ran.push("retention");
        if (failing === "retention") throw new Error("prune broke");
        return { deleted: 0 };
      },
    });
  const run = (failing?: string) =>
    runScheduledJob({
      job: { id: "storage-maintenance" },
      report: () => {},
      scheduledAt: new Date(0),
      steps: async () => steps(failing),
      store: unrecorded,
    });
  try {
    expect(steps().map((step) => [step.name, step.operation])).toEqual([
      ["blobGarbageCollection", "blob.maintenance"],
      ["documentBaselineStageCleanup", "document.maintenance"],
      ["jobRunRetention", "jobs.retention"],
    ]);
    await run();
    expect(ran).toEqual(["blobs", "stages", "retention"]);
    for (const [failing, failed] of [
      ["blobs", "blobGarbageCollection"],
      ["stages", "documentBaselineStageCleanup"],
      ["retention", "jobRunRetention"],
    ]) {
      ran.length = 0;
      await expect(run(failing)).rejects.toMatchObject({
        failedSteps: [failed],
      });
      expect(ran).toEqual(["blobs", "stages", "retention"]);
    }
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});
