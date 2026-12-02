import { describe, expect, test } from "bun:test";
import {
  type DocumentIndexEvent,
  type DocumentIndexMachineState,
  type DocumentIndexTransition,
  INITIAL_DOCUMENT_INDEX_MACHINE_STATE,
  transitionDocumentIndex,
} from "./documentIndexMachine";

const INITIAL = { forceRefresh: false, reportProgress: true } as const;
const REFRESH = { forceRefresh: true, reportProgress: false } as const;

function run(
  events: ReadonlyArray<DocumentIndexEvent>,
  from: DocumentIndexMachineState = INITIAL_DOCUMENT_INDEX_MACHINE_STATE,
): {
  readonly effects: DocumentIndexTransition["effect"][];
  state: DocumentIndexMachineState;
} {
  let state = from;
  const effects: DocumentIndexTransition["effect"][] = [];
  for (const event of events) {
    const transition = transitionDocumentIndex(state, event);
    state = transition.state;
    effects.push(transition.effect);
  }
  return { effects, state };
}

function completed(
  passId: number,
  counts: { indexedCount: number; indexedThisRun: number; totalCount: number },
): DocumentIndexEvent {
  return { ...counts, passId, type: "completed" };
}

describe("transitionDocumentIndex", () => {
  test("reports an initial pass's progress and readiness", () => {
    const { effects, state } = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      { indexedCount: 0, passId: 1, totalCount: 3, type: "progress" },
    ]);
    expect(effects[1]).toEqual({
      pass: { ...INITIAL, passId: 1 },
      type: "begin",
    });
    expect(state.snapshot).toEqual({
      revision: 0,
      state: { indexedCount: 0, status: "indexing", totalCount: 3 },
    });

    const done = run(
      [completed(1, { indexedCount: 3, indexedThisRun: 3, totalCount: 3 })],
      state,
    );
    expect(done.state.phase).toEqual({ status: "idle" });
    expect(done.state.snapshot).toEqual({
      revision: 1,
      state: { indexedCount: 3, status: "ready", totalCount: 3 },
    });
  });

  test("advances the revision only when a pass indexed documents or was forced", () => {
    const quiet = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      completed(1, { indexedCount: 2, indexedThisRun: 0, totalCount: 2 }),
    ]);
    expect(quiet.state.snapshot.revision).toBe(0);

    const forced = run(
      [
        { ...REFRESH, type: "request" },
        completed(2, { indexedCount: 2, indexedThisRun: 0, totalCount: 2 }),
      ],
      quiet.state,
    );
    expect(forced.state.snapshot.revision).toBe(1);
  });

  test("merges requests during a pass into one follow-up that reports no progress", () => {
    const { effects, state } = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      { ...REFRESH, type: "request" },
      { ...REFRESH, type: "request" },
      completed(1, { indexedCount: 1, indexedThisRun: 1, totalCount: 2 }),
    ]);
    expect(effects.filter((effect) => effect.type === "begin")).toEqual([
      { pass: { ...INITIAL, passId: 1 }, type: "begin" },
      { pass: { ...REFRESH, passId: 2 }, type: "begin" },
    ]);
    expect(state.phase).toEqual({
      pass: { ...REFRESH, passId: 2 },
      queued: null,
      status: "running",
    });

    const unreported = run(
      [{ indexedCount: 1, passId: 2, totalCount: 2, type: "progress" }],
      state,
    );
    expect(unreported.state).toBe(state);
  });

  test("keeps a failed pass's revision and still runs the queued pass", () => {
    const { effects, state } = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      { ...REFRESH, type: "request" },
      { message: "disk I/O error", passId: 1, type: "failed" },
    ]);
    expect(state.snapshot).toEqual({
      revision: 0,
      state: { message: "disk I/O error", status: "error" },
    });
    expect(effects.at(-1)).toEqual({
      pass: { ...REFRESH, passId: 2 },
      type: "begin",
    });
  });

  test("resets an abandoned initial pass but keeps a refresh pass's state", () => {
    const initial = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      { indexedCount: 1, passId: 1, totalCount: 4, type: "progress" },
      { passId: 1, type: "abandoned" },
    ]);
    expect(initial.state.snapshot.state).toEqual({ status: "idle" });

    const ready = run(
      [
        { ...INITIAL, type: "request" },
        completed(2, { indexedCount: 4, indexedThisRun: 3, totalCount: 4 }),
        { ...REFRESH, type: "request" },
        { passId: 3, type: "abandoned" },
      ],
      initial.state,
    );
    expect(ready.state.snapshot).toEqual({
      revision: 1,
      state: { indexedCount: 4, status: "ready", totalCount: 4 },
    });
    expect(ready.state.phase).toEqual({ status: "idle" });
  });

  test("keeps a ready index ready when a later initial pass is abandoned before progress", () => {
    const { state } = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      completed(1, { indexedCount: 2, indexedThisRun: 2, totalCount: 2 }),
      { ...INITIAL, type: "request" },
      { passId: 2, type: "abandoned" },
    ]);
    expect(state.snapshot).toEqual({
      revision: 1,
      state: { indexedCount: 2, status: "ready", totalCount: 2 },
    });
  });

  test("ignores a pass from before a stop once a new one runs", () => {
    const { state } = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      { type: "stop" },
      { type: "start" },
      { ...INITIAL, type: "request" },
      completed(1, { indexedCount: 9, indexedThisRun: 9, totalCount: 9 }),
      { indexedCount: 9, passId: 1, totalCount: 9, type: "progress" },
    ]);
    expect(state.phase).toEqual({
      pass: { ...INITIAL, passId: 2 },
      queued: null,
      status: "running",
    });
    expect(state.snapshot).toEqual({ revision: 0, state: { status: "idle" } });

    const current = run(
      [completed(2, { indexedCount: 2, indexedThisRun: 2, totalCount: 2 })],
      state,
    );
    expect(current.state.snapshot).toEqual({
      revision: 1,
      state: { indexedCount: 2, status: "ready", totalCount: 2 },
    });
  });

  test("ignores requests while stopped and resets the state on stop", () => {
    const stopped = run([{ ...INITIAL, type: "request" }]);
    expect(stopped.state).toBe(INITIAL_DOCUMENT_INDEX_MACHINE_STATE);
    expect(stopped.effects).toEqual([{ type: "none" }]);

    const { state } = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      completed(1, { indexedCount: 1, indexedThisRun: 1, totalCount: 1 }),
      { type: "stop" },
      { ...REFRESH, type: "request" },
    ]);
    expect(state.phase).toEqual({ status: "stopped" });
    expect(state.snapshot).toEqual({ revision: 1, state: { status: "idle" } });
  });

  test("keeps the snapshot object when a transition changes nothing hosts read", () => {
    const stoppedIdle = run([{ type: "start" }, { type: "stop" }]);
    expect(stoppedIdle.state.snapshot).toBe(
      INITIAL_DOCUMENT_INDEX_MACHINE_STATE.snapshot,
    );

    const ready = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      completed(1, { indexedCount: 2, indexedThisRun: 2, totalCount: 2 }),
    ]);
    const settled = run(
      [
        { ...INITIAL, type: "request" },
        { indexedCount: 2, passId: 2, totalCount: 2, type: "progress" },
        completed(2, { indexedCount: 2, indexedThisRun: 0, totalCount: 2 }),
      ],
      ready.state,
    );
    expect(settled.state.snapshot).toBe(ready.state.snapshot);
  });

  test("becomes ready only when a pass completes, with the revision it publishes", () => {
    const caughtUp = run([
      { type: "start" },
      { ...INITIAL, type: "request" },
      { indexedCount: 3, passId: 1, totalCount: 3, type: "progress" },
    ]);
    expect(caughtUp.state.snapshot).toEqual({
      revision: 0,
      state: { indexedCount: 3, status: "indexing", totalCount: 3 },
    });

    const ready = run(
      [completed(1, { indexedCount: 3, indexedThisRun: 3, totalCount: 3 })],
      caughtUp.state,
    );
    const behind = run(
      [
        { ...INITIAL, type: "request" },
        { indexedCount: 3, passId: 2, totalCount: 4, type: "progress" },
      ],
      ready.state,
    );
    expect(behind.state.snapshot).toEqual({
      revision: 1,
      state: { indexedCount: 3, status: "indexing", totalCount: 4 },
    });
  });
});
