import { expect, test } from "bun:test";
import {
  initialAppRuntimeState,
  transitionAppRuntimeState,
} from "./appRuntimeMachine";

test("transitionAppRuntimeState enforces Rust lifecycle order, stale generation rejection, switch, lock, and retry", () => {
  const s0 = initialAppRuntimeState(true);
  expect(s0).toEqual({ generation: 0, status: "locked" });

  const unlocked = transitionAppRuntimeState(s0, {
    hasIdentity: false,
    type: "unlock",
  });
  expect(unlocked).toEqual({
    changed: true,
    effect: "none",
    state: { generation: 0, status: "keyless" },
  });

  const opening1 = transitionAppRuntimeState(unlocked.state, {
    type: "identity-selected",
  });
  expect(opening1).toEqual({
    changed: true,
    effect: "open_engine",
    state: { generation: 1, status: "opening_engine" },
  });

  // Identity switch mid-open bumps generation to 2 and rejects stale gen=1 open.
  const opening2 = transitionAppRuntimeState(opening1.state, {
    type: "identity-switched",
  });
  expect(opening2).toEqual({
    changed: true,
    effect: "open_engine",
    state: { generation: 2, status: "opening_engine" },
  });

  const staleOpen = transitionAppRuntimeState(opening2.state, {
    generation: 1,
    type: "engine-opened",
  });
  expect(staleOpen.changed).toBe(false);
  expect(staleOpen.state).toBe(opening2.state);

  const restoring = transitionAppRuntimeState(opening2.state, {
    generation: 2,
    type: "engine-opened",
  });
  expect(restoring).toEqual({
    changed: true,
    effect: "restore_session",
    state: { generation: 2, status: "restoring_session" },
  });

  const bootstrapping = transitionAppRuntimeState(restoring.state, {
    generation: 2,
    type: "session-restored",
  });
  expect(bootstrapping).toEqual({
    changed: true,
    effect: "bootstrap_system",
    state: { generation: 2, status: "bootstrapping" },
  });

  const failed = transitionAppRuntimeState(bootstrapping.state, {
    error: "bootstrap failed",
    generation: 2,
    type: "bootstrap-failed",
  });
  expect(failed).toEqual({
    changed: true,
    effect: "close_engine",
    state: { error: "bootstrap failed", generation: 2, status: "error" },
  });

  const retried = transitionAppRuntimeState(failed.state, {
    hasIdentity: true,
    type: "retry",
  });
  expect(retried).toEqual({
    changed: true,
    effect: "open_engine",
    state: { generation: 3, status: "opening_engine" },
  });

  const ready = transitionAppRuntimeState(
    transitionAppRuntimeState(
      transitionAppRuntimeState(retried.state, {
        generation: 3,
        type: "engine-opened",
      }).state,
      { generation: 3, type: "session-restored" },
    ).state,
    { generation: 3, type: "bootstrap-completed" },
  );
  expect(ready).toEqual({
    changed: true,
    effect: "none",
    state: { generation: 3, status: "ready" },
  });

  const locked = transitionAppRuntimeState(ready.state, { type: "lock" });
  expect(locked).toEqual({
    changed: true,
    effect: "close_engine",
    state: { generation: 4, status: "locked" },
  });
});
