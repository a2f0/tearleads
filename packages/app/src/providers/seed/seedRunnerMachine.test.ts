import { expect, test } from "bun:test";
import {
  INITIAL_SEED_RUNNER_STATE,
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
    reloadRecommended: false,
    runId: 1,
    summary: "Continuity dataset seeded.",
    type: "complete",
  });
  expect(completed).toEqual({
    details: ["Synced 29 documents."],
    kind: "continuity",
    reloadRecommended: false,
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
  const cancelling = transitionSeedRunner(running, { type: "cancel" });
  expect(cancelling.status).toBe("cancelling");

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
