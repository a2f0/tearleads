import { expect, test } from "bun:test";
import {
  INITIAL_SEED_RUNNER_STATE,
  isSeedRunnerBusy,
  transitionSeedRunner,
} from "./seedRunnerMachine";

test("transitions through running, progress, and completed states", () => {
  const started = transitionSeedRunner(INITIAL_SEED_RUNNER_STATE, {
    kind: "continuity",
    runId: 1,
    step: "Loading Continuity assets",
    type: "start",
  });
  expect(started).toEqual({
    kind: "continuity",
    runId: 1,
    status: "running",
    step: "Loading Continuity assets",
  });

  const progressed = transitionSeedRunner(started, {
    completed: 5,
    runId: 1,
    step: "Seeding contact/4",
    total: 38,
    type: "progress",
  });
  expect(progressed).toEqual({
    completed: 5,
    kind: "continuity",
    runId: 1,
    status: "running",
    step: "Seeding contact/4",
    total: 38,
  });

  const completed = transitionSeedRunner(progressed, {
    details: ["Synced 29 documents."],
    runId: 1,
    summary: "Continuity dataset seeded.",
    type: "complete",
  });
  expect(completed).toEqual({
    details: ["Synced 29 documents."],
    kind: "continuity",
    status: "completed",
    summary: "Continuity dataset seeded.",
  });
});

test("ignores concurrent starts and stale runId updates", () => {
  const running = transitionSeedRunner(INITIAL_SEED_RUNNER_STATE, {
    kind: "sync-refusals",
    runId: 2,
    step: "Seeding remote fixtures",
    type: "start",
  });

  expect(
    transitionSeedRunner(running, {
      kind: "continuity",
      runId: 3,
      step: "Duplicate",
      type: "start",
    }),
  ).toBe(running);

  expect(
    transitionSeedRunner(running, {
      completed: 1,
      runId: 1,
      step: "Stale progress",
      total: 2,
      type: "progress",
    }),
  ).toBe(running);

  expect(
    transitionSeedRunner(running, {
      error: "Stale error",
      runId: 1,
      type: "fail",
    }),
  ).toBe(running);
});

test("handles cancellation and reset transitions cleanly", () => {
  const running = transitionSeedRunner(INITIAL_SEED_RUNNER_STATE, {
    kind: "continuity",
    runId: 4,
    step: "Seeding note/0",
    type: "start",
  });
  const cancelling = transitionSeedRunner(running, {
    runId: 4,
    type: "cancel",
  });
  expect(cancelling.status).toBe("cancelling");
  expect(transitionSeedRunner(running, { runId: 99, type: "cancel" })).toBe(
    running,
  );
  expect(transitionSeedRunner(running, { type: "reset" })).toBe(running);

  const cancelled = transitionSeedRunner(cancelling, {
    runId: 4,
    summary: "Seeding cancelled. Re-run to resume from where it stopped.",
    type: "cancelled",
  });
  expect(cancelled).toEqual({
    kind: "continuity",
    status: "cancelled",
    summary: "Seeding cancelled. Re-run to resume from where it stopped.",
  });

  expect(transitionSeedRunner(cancelled, { type: "reset" })).toEqual(
    INITIAL_SEED_RUNNER_STATE,
  );
});

test("enters settling on identity change and stays busy until the aborted run finishes", () => {
  const running = transitionSeedRunner(INITIAL_SEED_RUNNER_STATE, {
    kind: "sync-refusals",
    runId: 7,
    step: "Writing local fixtures",
    type: "start",
  });
  const settling = transitionSeedRunner(running, { type: "identity-changed" });
  expect(settling).toEqual({ runId: 7, status: "settling" });
  expect(isSeedRunnerBusy(settling)).toBe(true);

  // Starting, resetting, or settling a different runId are ignored while settling.
  expect(
    transitionSeedRunner(settling, {
      kind: "continuity",
      runId: 8,
      step: "Next run",
      type: "start",
    }),
  ).toBe(settling);
  expect(transitionSeedRunner(settling, { type: "reset" })).toBe(settling);
  expect(
    transitionSeedRunner(settling, {
      runId: 6,
      summary: "Stale",
      type: "cancelled",
    }),
  ).toBe(settling);

  // When the aborted run finally settles, state returns cleanly to idle.
  expect(
    transitionSeedRunner(settling, {
      runId: 7,
      summary: "Cancelled",
      type: "cancelled",
    }),
  ).toEqual(INITIAL_SEED_RUNNER_STATE);
});

test("round-trips every seed kind through the core machine", () => {
  for (const kind of [
    "continuity",
    "disaster-recovery",
    "sync-refusals",
  ] as const) {
    const running = transitionSeedRunner(INITIAL_SEED_RUNNER_STATE, {
      kind,
      runId: 1,
      step: "Seeding",
      type: "start",
    });
    expect(running).toEqual({
      kind,
      runId: 1,
      status: "running",
      step: "Seeding",
    });
    expect(
      transitionSeedRunner(running, {
        details: [],
        runId: 1,
        summary: "Seeded.",
        type: "complete",
      }),
    ).toEqual({ details: [], kind, status: "completed", summary: "Seeded." });
  }
});
