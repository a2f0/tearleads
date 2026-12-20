import { describe, expect, test } from "bun:test";
import {
  type EngineKeyRotationEvent,
  type EngineKeyRotationState,
  INITIAL_ENGINE_KEY_ROTATION_STATE,
  type KeyRotationCheck,
  type KeyRotationConnection,
  type KeyRotationOutcome,
  type KeyRotationTiming,
  nextKeyRotationCheckAt,
  transitionEngineKeyRotation,
} from "./engineKeyRotationMachine";

const TIMING: KeyRotationTiming = {
  afterConnectMs: 0,
  maxQuietWaitMs: 10,
  maxRetryMs: 100,
  minIntervalMs: 30,
  repeatMs: null,
};
const CONNECTED: KeyRotationConnection = {
  organizationId: "own",
  quiet: true,
  userId: "alice",
};

/** Plays events at given times and records when checks start, and for whom. */
function play(timing = TIMING) {
  let state: EngineKeyRotationState = INITIAL_ENGINE_KEY_ROTATION_STATE;
  const started: string[] = [];
  const at = (now: number, event: EngineKeyRotationEvent) => {
    const before = state;
    state = transitionEngineKeyRotation(state, event, now, timing);
    if (
      state.status === "checking" &&
      !(before.status === "checking" && before.check === state.check)
    )
      started.push(`${now} ${state.check.userId}`);
  };
  return {
    at,
    connect: (now: number, connection: KeyRotationConnection | null) =>
      at(now, { connection, type: "status-pushed" }),
    /** Ends the check under way, or `check` if it is given. */
    finish(now: number, outcome: KeyRotationOutcome, check?: KeyRotationCheck) {
      const ended = check ?? this.check();
      at(now, { check: ended, outcome, type: "check-finished" });
    },
    check(): KeyRotationCheck {
      if (state.status !== "checking") throw new Error("no check under way");
      return state.check;
    },
    nextAt: () => nextKeyRotationCheckAt(state, timing),
    started,
    state: () => state,
  };
}

describe("engine key rotation", () => {
  test("a connection asks for one check, however often its status repeats", () => {
    const p = play();
    p.connect(0, CONNECTED);
    p.finish(1, "checked");
    for (let now = 2; now < 200; now += 20) p.connect(now, { ...CONNECTED });
    expect(p.started).toEqual(["0 alice"]);
    expect(p.nextAt()).toBeNull();
  });

  test("a status that repeats changes nothing while a check waits", () => {
    const p = play();
    p.connect(0, { ...CONNECTED, quiet: false });
    const waiting = p.state();
    p.connect(4, { ...CONNECTED, quiet: false });
    expect(p.state()).toBe(waiting);
    expect(p.nextAt()).toBe(10);
  });

  test("an interrupted check stays due and is no failure", () => {
    const p = play();
    p.connect(0, CONNECTED);
    p.finish(5, "interrupted");
    expect(p.nextAt()).toBe(35);
    p.at(35, { type: "time-passed" });
    p.finish(40, "failed");
    expect(p.nextAt()).toBe(70);
    expect(p.started).toEqual(["0 alice", "35 alice"]);
  });

  test("a status that was read counts only if none has been pushed since", () => {
    const read = play();
    read.at(0, { connection: CONNECTED, type: "status-read" });
    expect(read.started).toEqual(["0 alice"]);

    const p = play();
    p.connect(0, null);
    const pushed = p.state();
    p.at(1, { connection: CONNECTED, type: "status-read" });
    expect(p.state()).toBe(pushed);
  });

  test("a connection that flaps waits out the interval", () => {
    const p = play();
    p.connect(0, CONNECTED);
    p.finish(2, "checked");
    p.connect(5, null);
    p.connect(6, CONNECTED);
    expect(p.nextAt()).toBe(32);
    p.at(31, { type: "time-passed" });
    expect(p.started).toHaveLength(1);
    p.at(32, { type: "time-passed" });
    expect(p.started).toEqual(["0 alice", "32 alice"]);
  });

  test("a check waits for sync to become quiet, but not for ever", () => {
    const p = play();
    p.connect(0, { ...CONNECTED, quiet: false });
    expect(p.started).toEqual([]);
    p.connect(4, CONNECTED);
    expect(p.started).toEqual(["4 alice"]);

    const busy = play();
    busy.connect(0, { ...CONNECTED, quiet: false });
    expect(busy.nextAt()).toBe(10);
    busy.at(10, { type: "time-passed" });
    expect(busy.started).toEqual(["10 alice"]);
  });

  test("a failed check stays due and waits longer each time, up to a limit", () => {
    const p = play();
    p.connect(0, CONNECTED);
    const waits: number[] = [];
    let now = 0;
    for (let failure = 0; failure < 4; failure += 1) {
      p.finish(now, "failed");
      const next = p.nextAt() ?? Number.NaN;
      waits.push(next - now);
      now = next;
      p.at(now, { type: "time-passed" });
    }
    expect(waits).toEqual([30, 60, 100, 100]);
    p.finish(now, "checked");
    expect(p.nextAt()).toBeNull();
  });

  test("a failure is tried again after the connection was lost", () => {
    const p = play();
    p.connect(0, CONNECTED);
    p.connect(1, null);
    p.finish(2, "failed");
    expect(p.nextAt()).toBeNull();
    p.connect(40, CONNECTED);
    expect(p.started).toEqual(["0 alice", "40 alice"]);
  });

  test("a wanted check runs at once, or on the next connection", () => {
    const p = play();
    p.connect(0, CONNECTED);
    p.finish(0, "skipped");
    p.at(5, { type: "check-wanted" });
    expect(p.started.slice(1)).toEqual(["5 alice"]);

    p.finish(6, "skipped");
    p.connect(7, null);
    p.at(8, { type: "check-wanted" });
    expect(p.nextAt()).toBeNull();
    p.connect(9, CONNECTED);
    expect(p.started.slice(2)).toEqual(["9 alice"]);
  });

  test("a check that is wanted during another one follows it", () => {
    const p = play();
    p.connect(0, CONNECTED);
    p.at(1, { type: "check-wanted" });
    p.finish(2, "skipped");
    expect(p.started).toEqual(["0 alice", "2 alice"]);
  });

  test.each([
    ["user", { userId: "bob" }],
    ["organization", { organizationId: "other" }],
  ])(
    "another %s starts afresh and the old result is dropped",
    (_name, change) => {
      const p = play();
      p.connect(0, CONNECTED);
      const old = p.check();
      p.connect(1, { ...CONNECTED, ...change });
      expect(p.started).toHaveLength(2);
      const before = p.state();
      p.finish(2, "failed", old);
      expect(p.state()).toBe(before);
      expect(p.check()).toMatchObject(change);
    },
  );

  test("a new connection is left to the first sync for a while", () => {
    const p = play({ ...TIMING, afterConnectMs: 50 });
    p.connect(0, CONNECTED);
    expect(p.started).toEqual([]);
    expect(p.nextAt()).toBe(50);
    p.at(50, { type: "time-passed" });
    expect(p.started).toEqual(["50 alice"]);

    const wanted = play({ ...TIMING, afterConnectMs: 50 });
    wanted.connect(0, CONNECTED);
    wanted.at(20, { type: "check-wanted" });
    expect(wanted.started).toEqual(["20 alice"]);
  });

  test("a check that repeats is due again later, or sooner if it is wanted", () => {
    const p = play({ ...TIMING, repeatMs: 500 });
    p.connect(0, CONNECTED);
    p.finish(1, "checked");
    expect(p.nextAt()).toBe(501);
    p.at(100, { type: "check-wanted" });
    expect(p.started).toEqual(["0 alice", "100 alice"]);
    p.finish(101, "failed");
    expect(p.nextAt()).toBe(131);
    p.at(131, { type: "time-passed" });
    p.finish(140, "checked");
    expect(p.nextAt()).toBe(640);
    // A new connection asks at once, because it may have missed something.
    p.connect(200, null);
    p.connect(300, CONNECTED);
    expect(p.started).toHaveLength(4);
  });

  test("nothing follows once it has stopped", () => {
    const p = play();
    p.connect(0, CONNECTED);
    const check = p.check();
    p.at(1, { type: "stopped" });
    p.finish(2, "failed", check);
    p.connect(3, CONNECTED);
    expect(p.state()).toEqual({ status: "stopped" });
    expect(p.started).toHaveLength(1);
  });
});
