import { describe, expect, test } from "bun:test";
import {
  type EngineKeyRotationEvent,
  type EngineKeyRotationState,
  INITIAL_ENGINE_KEY_ROTATION_STATE,
  type KeyRotationCheck,
  type KeyRotationConnection,
  type KeyRotationOutcome,
  type KeyRotationTiming,
  nextKeyRotationCheck,
  transitionEngineKeyRotation,
} from "./engineKeyRotationMachine";

const TIMING: KeyRotationTiming = {
  feedIntervalMs: 600,
  maxQuietWaitMs: 10,
  maxRetryMs: 100,
  minIntervalMs: 30,
};
const PERSONAL = { kind: "personal", organizationId: "own" } as const;
const SHARED = { kind: "shared", organizationId: "team" } as const;

const CONNECTED: KeyRotationConnection = {
  membershipsRevision: "r1",
  quiet: true,
  targets: [PERSONAL],
  userId: "alice",
};
const IN_A_TEAM: KeyRotationConnection = { ...CONNECTED, targets: [SHARED] };

/** Plays events at given times and records which checks start, and when. */
function play(
  initial: EngineKeyRotationState = INITIAL_ENGINE_KEY_ROTATION_STATE,
) {
  let state = initial;
  const started: string[] = [];
  const at = (now: number, event: EngineKeyRotationEvent) => {
    const before = state;
    state = transitionEngineKeyRotation(state, event, now, TIMING);
    if (
      state.status === "checking" &&
      !(before.status === "checking" && before.check === state.check)
    ) {
      const { reason, target } = state.check;
      started.push(`${now} ${target.organizationId} ${reason}`);
    }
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
    nextAt: () => nextKeyRotationCheck(state, TIMING)?.at ?? null,
    started,
    state: () => state,
  };
}

describe("engine key rotation", () => {
  test("a connection checks every organization, one at a time", () => {
    const p = play();
    p.connect(0, { ...CONNECTED, targets: [PERSONAL, SHARED] });
    expect(p.started).toEqual(["0 own connection"]);
    p.finish(5, "skipped");
    expect(p.started).toEqual(["0 own connection", "5 team connection"]);
    p.finish(8, "checked");
    expect(p.nextAt()).toBeNull();
  });

  test("a status that was read counts only if none has been pushed since", () => {
    const read = play();
    read.at(0, { connection: CONNECTED, type: "status-read" });
    expect(read.started).toEqual(["0 own connection"]);

    const p = play();
    p.connect(0, IN_A_TEAM);
    const pushed = p.state();
    p.at(1, { connection: CONNECTED, type: "status-read" });
    expect(p.state()).toBe(pushed);
  });

  test("the status repeats on every sync step and asks for nothing new", () => {
    const p = play();
    p.connect(0, CONNECTED);
    p.finish(1, "checked");
    for (let now = 2; now < 200; now += 20) p.connect(now, { ...CONNECTED });
    expect(p.started).toEqual(["0 own connection"]);
  });

  test("a connection that flaps waits out the interval", () => {
    const p = play();
    p.connect(0, IN_A_TEAM);
    p.finish(2, "checked");
    p.connect(5, null);
    p.connect(6, IN_A_TEAM);
    expect(p.started).toHaveLength(1);
    expect(p.nextAt()).toBe(32);
    p.at(31, { type: "time-passed" });
    expect(p.started).toHaveLength(1);
    p.at(32, { type: "time-passed" });
    expect(p.started).toEqual(["0 team connection", "32 team connection"]);
  });

  test("a new membership list checks the shared organizations again", () => {
    const p = play();
    p.connect(0, { ...CONNECTED, targets: [PERSONAL, SHARED] });
    p.finish(1, "checked");
    p.finish(2, "checked");
    p.connect(50, {
      ...CONNECTED,
      membershipsRevision: "r2",
      targets: [PERSONAL, SHARED],
    });
    expect(p.started.slice(2)).toEqual(["50 team connection"]);
  });

  test("an organization that appears in the list later is checked", () => {
    const p = play();
    p.connect(0, { ...CONNECTED, membershipsRevision: null });
    p.finish(1, "skipped");
    p.connect(2, { ...CONNECTED, targets: [PERSONAL, SHARED] });
    expect(p.started).toEqual(["0 own connection", "2 team connection"]);
  });

  test("a check waits for sync to become quiet, but not for ever", () => {
    const p = play();
    p.connect(0, { ...CONNECTED, quiet: false });
    expect(p.started).toEqual([]);
    p.connect(4, CONNECTED);
    expect(p.started).toEqual(["4 own connection"]);

    const busy = play();
    busy.connect(0, { ...CONNECTED, quiet: false });
    expect(busy.nextAt()).toBe(10);
    busy.at(10, { type: "time-passed" });
    expect(busy.started).toEqual(["10 own connection"]);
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
    expect(p.started).toEqual(["0 own connection", "40 own connection"]);
  });

  test("a busy feed brings a checked organization up rarely", () => {
    const p = play();
    p.connect(0, IN_A_TEAM);
    p.finish(0, "checked");
    for (let now = 50; now < 600; now += 50)
      p.at(now, { type: "feed-changed" });
    expect(p.started).toHaveLength(1);
    p.at(600, { type: "time-passed" });
    expect(p.started.slice(1)).toEqual(["600 team feed"]);
  });

  test("a feed change is followed soon where nothing had to be checked yet", () => {
    const p = play();
    p.connect(0, IN_A_TEAM);
    p.finish(0, "skipped");
    p.at(10, { type: "feed-changed" });
    expect(p.nextAt()).toBe(30);
  });

  test("a new connection does not wait for the slower pace of the feed", () => {
    const p = play();
    p.connect(0, IN_A_TEAM);
    p.finish(0, "checked");
    p.at(10, { type: "feed-changed" });
    p.connect(20, null);
    p.connect(40, IN_A_TEAM);
    expect(p.started.slice(1)).toEqual(["40 team connection"]);
  });

  test("a feed change leaves the personal organization alone", () => {
    const p = play();
    p.connect(0, CONNECTED);
    p.finish(0, "skipped");
    p.at(50, { type: "feed-changed" });
    expect(p.nextAt()).toBeNull();
  });

  test("an unfinished removal brings the personal organization up", () => {
    const p = play();
    p.connect(0, { ...CONNECTED, targets: [PERSONAL, SHARED] });
    p.finish(0, "skipped");
    p.finish(0, "skipped");
    p.at(5, { type: "removal-unfinished" });
    expect(p.started.slice(2)).toEqual(["5 own connection"]);
  });

  test("another user starts afresh and the old check's result is dropped", () => {
    const p = play();
    p.connect(0, CONNECTED);
    const old = p.check();
    p.connect(1, { ...CONNECTED, userId: "bob" });
    expect(p.started).toHaveLength(2);
    const before = p.state();
    p.finish(2, "failed", old);
    expect(p.state()).toBe(before);
    expect(p.check().userId).toBe("bob");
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
