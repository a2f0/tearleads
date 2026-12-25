import { describe, expect, test } from "bun:test";
import {
  initialThumbnailBackfillState,
  publicThumbnailBackfillPhase,
  type ThumbnailBackfillEvent,
  type ThumbnailBackfillState,
  transitionThumbnailBackfill,
} from "./thumbnailBackfillMachine";

function play(
  state: ThumbnailBackfillState,
  events: ReadonlyArray<ThumbnailBackfillEvent>,
) {
  const effects: unknown[] = [];
  let current = state;
  for (const event of events) {
    const transition = transitionThumbnailBackfill(current, event);
    effects.push(...transition.effects);
    current = transition.state;
  }
  return { effects, state: current };
}

describe("thumbnail backfill machine", () => {
  test("waits for a database, then runs a pass to idle", () => {
    const { effects, state } = play(initialThumbnailBackfillState(true), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { done: 1, run: 1, total: 2, type: "progressed" },
      { run: 1, type: "finished" },
    ]);
    expect(effects).toEqual([{ run: 1, type: "start" }]);
    expect(state.phase).toEqual({ status: "idle" });
  });

  test("reports progress only for the current pass", () => {
    const { state } = play(initialThumbnailBackfillState(true), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { done: 1, run: 1, total: 4, type: "progressed" },
      { done: 9, run: 7, total: 9, type: "progressed" },
    ]);
    expect(state.phase).toEqual({
      done: 1,
      run: 1,
      status: "running",
      total: 4,
    });
    expect(publicThumbnailBackfillPhase(state.phase)).toEqual({
      done: 1,
      status: "running",
      total: 4,
    });
  });

  test("turning the setting off aborts the pass; turning it on starts another", () => {
    const { effects, state } = play(initialThumbnailBackfillState(true), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { enabled: false, type: "settingChanged" },
      { run: 1, type: "finished" },
      { enabled: true, type: "settingChanged" },
    ]);
    expect(effects).toEqual([
      { run: 1, type: "start" },
      { run: 1, type: "abort" },
      { run: 2, type: "start" },
    ]);
    expect(state.phase).toMatchObject({ run: 2, status: "running" });
  });

  test("a new database ends the old pass and starts one for it", () => {
    const { effects, state } = play(initialThumbnailBackfillState(true), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { databaseKey: "db-1", type: "databaseChanged" },
      { databaseKey: "db-2", type: "databaseChanged" },
      { run: 1, type: "finished" },
    ]);
    expect(effects).toEqual([
      { run: 1, type: "start" },
      { run: 1, type: "abort" },
      { run: 2, type: "start" },
    ]);
    expect(state.phase).toMatchObject({ run: 2, status: "running" });
  });

  test("a closed database aborts the pass and waits", () => {
    const { effects, state } = play(initialThumbnailBackfillState(true), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { databaseKey: null, type: "databaseChanged" },
    ]);
    expect(effects).toEqual([
      { run: 1, type: "start" },
      { run: 1, type: "abort" },
    ]);
    expect(state.phase).toEqual({ status: "waiting" });
  });

  test("a resting phase keeps its identity when nothing about it changed", () => {
    const off = initialThumbnailBackfillState(false);
    const { state } = play(off, [
      { databaseKey: "db-1", type: "databaseChanged" },
      { databaseKey: "db-2", type: "databaseChanged" },
    ]);
    expect(state.phase).toBe(off.phase);
  });

  test("stays off with the setting off, whatever the database does", () => {
    const { effects, state } = play(initialThumbnailBackfillState(false), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { type: "requested" },
    ]);
    expect(effects).toEqual([]);
    expect(state).toMatchObject({
      databaseKey: "db-1",
      phase: { status: "off" },
    });
  });

  test("requests during a pass run one more pass after it", () => {
    const { effects, state } = play(initialThumbnailBackfillState(true), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { type: "requested" },
      { type: "requested" },
      { run: 1, type: "finished" },
      { run: 2, type: "finished" },
    ]);
    expect(effects).toEqual([
      { run: 1, type: "start" },
      { run: 2, type: "start" },
    ]);
    expect(state.phase).toEqual({ status: "idle" });
  });

  test("a request from idle starts a pass; off or waiting, it does nothing", () => {
    const idle = play(initialThumbnailBackfillState(true), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { run: 1, type: "finished" },
      { type: "requested" },
    ]);
    expect(idle.effects.at(-1)).toEqual({ run: 2, type: "start" });
    const waiting = play(initialThumbnailBackfillState(true), [
      { type: "requested" },
      { databaseKey: "db-1", type: "databaseChanged" },
      { run: 1, type: "finished" },
    ]);
    expect(waiting.effects).toEqual([{ run: 1, type: "start" }]);
    expect(waiting.state.phase).toEqual({ status: "idle" });
  });
  test("stopping ends the pass but keeps the database, so a request runs another", () => {
    const { effects, state } = play(initialThumbnailBackfillState(true), [
      { databaseKey: "db-1", type: "databaseChanged" },
      { type: "requested" },
      { type: "stopped" },
      // The stopped pass finishing late changes nothing.
      { run: 1, type: "finished" },
    ]);
    expect(effects).toEqual([
      { run: 1, type: "start" },
      { run: 1, type: "abort" },
    ]);
    expect(state).toMatchObject({
      databaseKey: "db-1",
      phase: { status: "idle" },
      rerunRequested: false,
    });
    const requested = transitionThumbnailBackfill(state, { type: "requested" });
    expect(requested.effects).toEqual([{ run: 2, type: "start" }]);
  });

  test("stopping while off or waiting changes no phase", () => {
    for (const enabled of [false, true]) {
      const initial = initialThumbnailBackfillState(enabled);
      const { effects, state } = play(initial, [{ type: "stopped" }]);
      expect(effects).toEqual([]);
      expect(state.phase).toBe(initial.phase);
    }
  });
});
