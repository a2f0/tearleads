import { describe, expect, test } from "bun:test";
import {
  hasSystemBootstrapCompleted,
  isSystemBootstrapHeld,
  type SystemBootstrapEvent,
  type SystemBootstrapState,
  transitionSystemBootstrap,
} from "./systemBootstrapMachine";

// The machine's wait for an account that could not say what it holds: the
// awaiting-account state, the events around it, and the count of unanswered
// runs it carries. The other states are in systemBootstrapMachine.test.ts.

const RUN_A = { name: "run-a" };
const RUN_B = { name: "run-b" };

const idle: SystemBootstrapState = { status: "idle" };
const waiting: SystemBootstrapState = {
  attempt: null,
  hasCompleted: false,
  status: "waiting",
};
const runningA: SystemBootstrapState = {
  hasCompleted: false,
  run: RUN_A,
  status: "running",
  wakePending: false,
};
const rerunningA: SystemBootstrapState = { ...runningA, hasCompleted: true };
const ready: SystemBootstrapState = { status: "ready" };
const awaitingAccountA: SystemBootstrapState = {
  hasCompleted: false,
  run: RUN_A,
  status: "awaiting-account",
  unansweredRuns: 1,
};

function run(
  state: SystemBootstrapState,
  events: ReadonlyArray<SystemBootstrapEvent>,
): SystemBootstrapState {
  return events.reduce(transitionSystemBootstrap, state);
}

describe("system bootstrap account pause", () => {
  test.each<
    [string, SystemBootstrapState, SystemBootstrapEvent, SystemBootstrapState]
  >([
    [
      "running + run-account-unknown starts the pause",
      runningA,
      { run: RUN_A, type: "run-account-unknown" },
      awaitingAccountA,
    ],
    [
      "rerun + run-account-unknown keeps the latch",
      rerunningA,
      { run: RUN_A, type: "run-account-unknown" },
      { ...awaitingAccountA, hasCompleted: true },
    ],
    [
      "awaiting-account + its pause ending carries the count",
      awaitingAccountA,
      { run: RUN_A, type: "account-pause-ended" },
      { ...waiting, unansweredRuns: 1 },
    ],
    [
      "awaiting-account + run-started for a newer input carries the count",
      awaitingAccountA,
      { run: RUN_B, type: "run-started" },
      { ...runningA, run: RUN_B, unansweredRuns: 1 },
    ],
    [
      "awaiting-account + input-missing",
      awaitingAccountA,
      { type: "input-missing" },
      waiting,
    ],
    [
      "awaiting-account + target-complete",
      awaitingAccountA,
      { type: "target-complete" },
      ready,
    ],
    ["awaiting-account + disable", awaitingAccountA, { type: "disable" }, idle],
    [
      "awaiting-account + account-reset starts its pauses over",
      { ...awaitingAccountA, unansweredRuns: 4 },
      { type: "account-reset" },
      { ...awaitingAccountA, unansweredRuns: 0 },
    ],
    [
      "a run asking again + account-reset forgets the count",
      { ...runningA, unansweredRuns: 3 },
      { type: "account-reset" },
      runningA,
    ],
    [
      "waiting to ask again + account-reset forgets the count",
      { ...waiting, unansweredRuns: 3 },
      { type: "account-reset" },
      waiting,
    ],
  ])("%s", (_name, state, event, next) => {
    expect(transitionSystemBootstrap(state, event)).toEqual(next);
  });

  test.each<[string, SystemBootstrapState, SystemBootstrapEvent]>([
    [
      "running A + run-account-unknown B",
      runningA,
      { run: RUN_B, type: "run-account-unknown" },
    ],
    [
      "waiting + run-account-unknown",
      waiting,
      { run: RUN_A, type: "run-account-unknown" },
    ],
    [
      "awaiting-account A + the pause of B ending",
      awaitingAccountA,
      { run: RUN_B, type: "account-pause-ended" },
    ],
    [
      "waiting + account-pause-ended",
      waiting,
      { run: RUN_A, type: "account-pause-ended" },
    ],
    [
      "running + account-pause-ended",
      runningA,
      { run: RUN_A, type: "account-pause-ended" },
    ],
    [
      "awaiting-account + a result of the run that paused",
      awaitingAccountA,
      { run: RUN_A, type: "run-succeeded" },
    ],
    [
      "awaiting-account + contacts-persisted",
      awaitingAccountA,
      { run: RUN_A, type: "contacts-persisted" },
    ],
    [
      "awaiting-account with its pauses started over + account-reset",
      { ...awaitingAccountA, unansweredRuns: 0 },
      { type: "account-reset" },
    ],
    [
      "running + account-reset with no count",
      runningA,
      { type: "account-reset" },
    ],
    [
      "waiting + account-reset with no count",
      waiting,
      { type: "account-reset" },
    ],
    ["ready + account-reset", ready, { type: "account-reset" }],
  ])("%s is ignored (same reference)", (_name, state, event) => {
    expect(transitionSystemBootstrap(state, event)).toBe(state);
  });

  test("a pause left over from an earlier run cannot end a newer one", () => {
    const paused = run(waiting, [
      { run: RUN_A, type: "run-started" },
      { run: RUN_A, type: "run-account-unknown" },
      { run: RUN_B, type: "run-started" },
      { run: RUN_B, type: "run-account-unknown" },
    ]);
    expect(paused).toEqual({
      hasCompleted: false,
      run: RUN_B,
      status: "awaiting-account",
      unansweredRuns: 2,
    });
    expect(
      transitionSystemBootstrap(paused, {
        run: RUN_A,
        type: "account-pause-ended",
      }),
    ).toBe(paused);
    expect(
      run(paused, [
        { run: RUN_B, type: "account-pause-ended" },
        { run: RUN_A, type: "run-started" },
        { run: RUN_A, type: "run-succeeded" },
      ]),
    ).toEqual(ready);
  });

  test("each run in a row the account cannot answer lengthens the count, and an answer drops it", () => {
    const askAgain: SystemBootstrapEvent[] = [
      { run: RUN_A, type: "account-pause-ended" },
      { run: RUN_A, type: "run-started" },
      { run: RUN_A, type: "run-account-unknown" },
    ];
    const thrice = run(runningA, [
      { run: RUN_A, type: "run-account-unknown" },
      ...askAgain,
      ...askAgain,
    ]);
    expect(thrice).toEqual({ ...awaitingAccountA, unansweredRuns: 3 });

    // The account answered, though the device is not done.
    const answered = run(thrice, [
      { run: RUN_A, type: "account-pause-ended" },
      { run: RUN_A, type: "run-started" },
      { run: RUN_A, type: "run-incomplete" },
    ]);
    expect(answered).toEqual({
      ...waiting,
      attempt: { run: RUN_A, wakePending: false },
    });
    expect(
      run(answered, [
        { run: RUN_B, type: "run-started" },
        { run: RUN_B, type: "run-account-unknown" },
      ]),
    ).toEqual({ ...awaitingAccountA, run: RUN_B });
    // A missing input abandons the question too.
    expect(run(thrice, [{ type: "input-missing" }])).toEqual(waiting);
  });

  test("a bootstrap that waits, pauses for the account or failed is held", () => {
    expect(
      (
        [
          "idle",
          "waiting",
          "running",
          "ready",
          "error",
          "awaiting-account",
        ] as const
      ).filter(isSystemBootstrapHeld),
    ).toEqual(["waiting", "error", "awaiting-account"]);
    expect(hasSystemBootstrapCompleted(awaitingAccountA)).toBe(false);
    expect(
      hasSystemBootstrapCompleted({ ...awaitingAccountA, hasCompleted: true }),
    ).toBe(true);
  });
});
