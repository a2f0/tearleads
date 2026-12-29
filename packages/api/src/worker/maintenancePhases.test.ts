import { expect, spyOn, test } from "bun:test";
import { type JobStep, runScheduledJob } from "../jobs/runJob";
import {
  storageMaintenanceSteps,
  transparencyWitnessingSteps,
} from "./maintenancePhases";

const unrecorded = {
  async start() {
    return "run";
  },
  async finish() {},
};

async function assertOrderedIsolatedJob(input: {
  readonly buildSteps: (
    onStep: (label: string) => () => Promise<{ readonly failed: number }>,
  ) => readonly JobStep[];
  readonly expectedSteps: readonly (readonly [string, string])[];
  readonly jobId: string;
}): Promise<void> {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  const ran: string[] = [];
  const makeSteps = (failing?: string) =>
    input.buildSteps((name) => async () => {
      ran.push(name);
      if (failing === name) throw new Error(`${name} broke`);
      return { failed: 0 };
    });
  const run = (failing?: string) =>
    runScheduledJob({
      job: { id: input.jobId },
      report: () => {},
      scheduledAt: new Date(0),
      steps: async () => makeSteps(failing),
      store: unrecorded,
    });

  try {
    expect(makeSteps().map((step) => [step.name, step.operation])).toEqual(
      input.expectedSteps.map(([name, operation]) => [name, operation]),
    );
    const expectedOrder = input.expectedSteps.map(([name]) => name);
    await run();
    expect(ran).toEqual(expectedOrder);
    for (const failing of expectedOrder) {
      ran.length = 0;
      await expect(run(failing)).rejects.toMatchObject({
        failedSteps: [failing],
      });
      expect(ran).toEqual(expectedOrder);
    }
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

test("the storage job collects blob garbage before pruning old job runs", async () => {
  await assertOrderedIsolatedJob({
    buildSteps: (onStep) =>
      storageMaintenanceSteps({
        blobGarbageCollection: onStep("blobGarbageCollection"),
        expiredCarriedRekeyStages: onStep("expiredCarriedRekeyStages"),
        jobRunRetention: onStep("jobRunRetention"),
      }),
    expectedSteps: [
      ["blobGarbageCollection", "blob.maintenance"],
      ["expiredCarriedRekeyStages", "container.stage-cleanup"],
      ["jobRunRetention", "jobs.retention"],
    ],
    jobId: "storage-maintenance",
  });
});

test("the transparency job sequences and signs before witnessing, keeping each step isolated", async () => {
  await assertOrderedIsolatedJob({
    buildSteps: (onStep) =>
      transparencyWitnessingSteps({
        sequenceAndSign: onStep("sequenceAndSign"),
        witnessCheckpoints: onStep("witnessCheckpoints"),
      }),
    expectedSteps: [
      ["sequenceAndSign", "transparency.sequence"],
      ["witnessCheckpoints", "transparency.witness"],
    ],
    jobId: "transparency-witnessing",
  });
});
