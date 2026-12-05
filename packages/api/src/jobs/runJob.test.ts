import { expect, spyOn, test } from "bun:test";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import {
  JobFailedError,
  type JobRunStore,
  type JobStep,
  runScheduledJob,
  summaryCounts,
} from "./runJob";

type Finished = Parameters<JobRunStore["finish"]>[1];

function memoryStore(
  options: { failStart?: boolean; failFinish?: boolean } = {},
) {
  const started: Parameters<JobRunStore["start"]>[0][] = [];
  const finished: [string, Finished][] = [];
  const store: JobRunStore = {
    async start(input) {
      if (options.failStart) throw new Error("database unavailable");
      started.push(input);
      return "run-1";
    },
    async finish(runId, input) {
      if (options.failFinish) throw new Error("database went away");
      finished.push([runId, input]);
    },
  };
  return { finished, started, store };
}

function silenced() {
  const spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}

let tick = 0;
const clock = () => {
  tick += 5;
  return new Date(Date.UTC(2026, 11, 4, 12, 0, 0, tick));
};

function run(
  steps: readonly JobStep[],
  store: JobRunStore,
  report: (
    error: unknown,
    operation: ApiDiagnosticOperation,
  ) => void = () => {},
) {
  return runScheduledJob({
    job: { id: "billing-maintenance" },
    now: clock,
    report,
    scheduledAt: new Date(Date.UTC(2026, 11, 4, 12)),
    steps: async () => steps,
    store,
  });
}

test("a successful run records each step's counts and returns the summaries", async () => {
  const restore = silenced();
  const { finished, started, store } = memoryStore();
  try {
    const summary = await run(
      [
        {
          name: "a",
          operation: "billing.purge",
          run: async () => {
            console.log("purging nothing");
            return { claimed: 0, nested: { purged: 2 }, failures: [1] };
          },
        },
        { name: "b", operation: "billing.seat-sync", run: async () => "ok" },
      ],
      store,
    );
    expect(summary).toEqual({
      a: { claimed: 0, failures: [1], nested: { purged: 2 } },
      b: "ok",
    });
    expect(started).toEqual([
      {
        jobId: "billing-maintenance",
        scheduledAt: new Date(Date.UTC(2026, 11, 4, 12)),
        startedAt: expect.any(Date),
      },
    ]);
    const [[runId, record] = []] = finished;
    expect(runId).toBe("run-1");
    expect(record?.status).toBe("succeeded");
    expect(record?.error).toBeNull();
    expect(record?.steps.map(({ startedAt, ...step }) => step)).toEqual([
      {
        counts: { claimed: 0, "nested.purged": 2 },
        // The clock also stamps the step's console line.
        durationMs: 10,
        error: null,
        failedItems: 0,
        name: "a",
        status: "succeeded",
      },
      {
        counts: {},
        durationMs: 5,
        error: null,
        failedItems: 0,
        name: "b",
        status: "succeeded",
      },
    ]);
    expect(record?.output.lines).toEqual([
      expect.objectContaining({
        level: "log",
        step: "a",
        text: "purging nothing",
      }),
    ]);
  } finally {
    restore();
  }
});

test("a throwing step is reported and recorded, later steps still run, and the run rejects", async () => {
  const restore = silenced();
  const { finished, store } = memoryStore();
  const reported: [string, ApiDiagnosticOperation][] = [];
  const ran: string[] = [];
  try {
    const outcome = run(
      [
        {
          name: "first",
          operation: "billing.trial-expiry",
          run: async () => {
            ran.push("first");
            throw new Error("trial expiry broke");
          },
        },
        {
          name: "second",
          operation: "billing.purge",
          run: async () => {
            ran.push("second");
            return { done: 1 };
          },
        },
      ],
      store,
      (error, operation) => reported.push([String(error), operation]),
    );
    await expect(outcome).rejects.toBeInstanceOf(JobFailedError);
    await expect(outcome).rejects.toMatchObject({ failedSteps: ["first"] });
    expect(ran).toEqual(["first", "second"]);
    expect(reported).toEqual([
      ["Error: trial expiry broke", "billing.trial-expiry"],
    ]);
    const record = finished[0]?.[1];
    expect(record?.status).toBe("failed");
    expect(record?.error).toBe("Steps failed: first");
    expect(record?.steps.map((step) => [step.name, step.status])).toEqual([
      ["first", "failed"],
      ["second", "succeeded"],
    ]);
    expect(record?.steps[0]?.error).toEqual({
      message: "trial expiry broke",
      name: "Error",
    });
    const [line] = record?.output.lines ?? [];
    expect(line?.level).toBe("error");
    expect(line?.step).toBe("first");
    expect(line?.text).toStartWith("first failed: Error: trial expiry broke\n");
  } finally {
    restore();
  }
});

test("a step whose summary counts failed items fails the run", async () => {
  const restore = silenced();
  const { finished, store } = memoryStore();
  try {
    await expect(
      run(
        [
          {
            name: "seat-sync",
            operation: "billing.seat-sync",
            run: async () => ({ attempted: 3, failed: 1, synced: 2 }),
          },
          {
            name: "purge",
            operation: "billing.purge",
            run: async () => ({ stages: { failed: 0 } }),
          },
          {
            // Only a non-negative integer is a count of failed items.
            name: "malformed",
            operation: "billing.purge",
            run: async () => ({ a: { failed: Number.NaN }, b: { failed: -2 } }),
          },
          {
            name: "fractional",
            operation: "billing.purge",
            run: async () => ({ failed: 0.5, nested: { failed: 2 } }),
          },
        ],
        store,
      ),
    ).rejects.toMatchObject({ failedSteps: ["seat-sync", "fractional"] });
    const steps = finished[0]?.[1].steps ?? [];
    expect(steps[0]).toMatchObject({ failedItems: 1, status: "failed" });
    expect(steps[1]).toMatchObject({ failedItems: 0, status: "succeeded" });
    expect(steps[2]).toMatchObject({ failedItems: 0, status: "succeeded" });
    expect(steps[3]).toMatchObject({ failedItems: 2, status: "failed" });
  } finally {
    restore();
  }
});

test("a run whose start cannot be recorded still runs, unrecorded", async () => {
  const restore = silenced();
  const { finished, store } = memoryStore({ failStart: true });
  const reported: ApiDiagnosticOperation[] = [];
  const ran: string[] = [];
  try {
    await run(
      [
        {
          name: "only",
          operation: "billing.purge",
          run: async () => {
            ran.push("only");
            return {};
          },
        },
      ],
      store,
      (_error, operation) => reported.push(operation),
    );
    expect(ran).toEqual(["only"]);
    expect(reported).toEqual(["jobs.record"]);
    expect(finished).toEqual([]);
  } finally {
    restore();
  }
});

test("a run whose end cannot be recorded reports it and keeps its outcome", async () => {
  const restore = silenced();
  const reported: ApiDiagnosticOperation[] = [];
  const report = (_error: unknown, operation: ApiDiagnosticOperation) =>
    reported.push(operation);
  try {
    const succeeded = memoryStore({ failFinish: true });
    await expect(
      run(
        [
          {
            name: "only",
            operation: "billing.purge",
            run: async () => ({ n: 1 }),
          },
        ],
        succeeded.store,
        report,
      ),
    ).resolves.toEqual({ only: { n: 1 } });
    expect(reported).toEqual(["jobs.record"]);

    const failed = memoryStore({ failFinish: true });
    await expect(
      run(
        [
          {
            name: "only",
            operation: "billing.purge",
            run: async () => {
              throw new Error("purge broke");
            },
          },
        ],
        failed.store,
        report,
      ),
    ).rejects.toBeInstanceOf(JobFailedError);
    expect(reported).toEqual(["jobs.record", "billing.purge", "jobs.record"]);
  } finally {
    restore();
  }
});

test("a run whose steps cannot be prepared is recorded as failed, reported, and rejects", async () => {
  const restore = silenced();
  const { finished, store } = memoryStore();
  const reported: [string, ApiDiagnosticOperation][] = [];
  try {
    await expect(
      runScheduledJob({
        job: { id: "billing-maintenance" },
        report: (error, operation) => reported.push([String(error), operation]),
        scheduledAt: new Date(0),
        steps: async () => {
          throw new Error("probe exploded");
        },
        store,
      }),
    ).rejects.toThrow("probe exploded");
    expect(reported).toEqual([["Error: probe exploded", "jobs.prepare"]]);
    const record = finished[0]?.[1];
    expect(record).toMatchObject({
      error: "probe exploded",
      status: "failed",
      steps: [],
    });
    expect(record?.output.lines[0]).toMatchObject({
      level: "error",
      step: null,
    });
  } finally {
    restore();
  }
});

test("console output from work outside the run is not kept", async () => {
  const restore = silenced();
  const { finished, store } = memoryStore();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const outcome = run(
      [
        {
          name: "slow",
          operation: "billing.purge",
          run: async () => {
            console.warn("inside before");
            await gate;
            console.warn("inside after");
            return {};
          },
        },
      ],
      store,
    );
    // Another request in the same isolate logs while the step waits.
    await Promise.resolve();
    console.warn("a concurrent request");
    release();
    await outcome;
    expect(finished[0]?.[1].output.lines.map((line) => line.text)).toEqual([
      "inside before",
      "inside after",
    ]);
  } finally {
    restore();
  }
});

test("secret values are redacted from the recorded output", async () => {
  const restore = silenced();
  const { finished, store } = memoryStore();
  const secret = "https://hc-ping.com/0d1f7f9e-secret";
  try {
    await runScheduledJob({
      job: { id: "storage-maintenance" },
      redact: [secret, undefined, "short"],
      report: () => {},
      scheduledAt: new Date(0),
      steps: async () => [
        {
          name: "ping",
          operation: "blob.maintenance",
          run: async () => {
            console.error(`ping to ${secret}/start failed (short)`);
            return {};
          },
        },
      ],
      store,
    });
    expect(finished[0]?.[1].output.lines[0]?.text).toBe(
      "ping to [redacted]/start failed (short)",
    );
  } finally {
    restore();
  }
});

test("secret values are redacted from recorded step and run errors", async () => {
  const restore = silenced();
  const secret = "sk_live_0d1f7f9e5a";
  const throwing = (message: string, name?: string) => async () => {
    const error = new Error(message);
    if (name) error.name = name;
    throw error;
  };
  try {
    const stepFailure = memoryStore();
    await expect(
      runScheduledJob({
        job: { id: "billing-maintenance" },
        redact: [secret],
        report: () => {},
        scheduledAt: new Date(0),
        steps: async () => [
          {
            name: "sync",
            operation: "billing.seat-sync",
            run: throwing(`Stripe refused key ${secret}`, `Stripe:${secret}`),
          },
        ],
        store: stepFailure.store,
      }),
    ).rejects.toBeInstanceOf(JobFailedError);
    const recorded = stepFailure.finished[0]?.[1];
    expect(recorded?.steps[0]?.error).toEqual({
      message: "Stripe refused key [redacted]",
      name: "Stripe:[redacted]",
    });
    expect(JSON.stringify(recorded)).not.toContain(secret);

    const prepareFailure = memoryStore();
    await expect(
      runScheduledJob({
        job: { id: "billing-maintenance" },
        redact: [secret],
        report: () => {},
        scheduledAt: new Date(0),
        steps: throwing(`connect with ${secret} failed`),
        store: prepareFailure.store,
      }),
    ).rejects.toThrow(secret);
    const prepared = prepareFailure.finished[0]?.[1];
    expect(prepared?.error).toBe("connect with [redacted] failed");
    expect(JSON.stringify(prepared)).not.toContain(secret);
  } finally {
    restore();
  }
});

test("summary counts keep finite numbers by path and skip lists", () => {
  expect(
    summaryCounts({
      dereferencedBlobs: { deleted: 2, failed: 0 },
      expiredStages: { failures: [{ id: 1 }], scannedStages: 4 },
      label: "x",
      ratio: Number.NaN,
    }),
  ).toEqual({
    "dereferencedBlobs.deleted": 2,
    "dereferencedBlobs.failed": 0,
    "expiredStages.scannedStages": 4,
  });
  expect(summaryCounts("ok")).toEqual({});
});
