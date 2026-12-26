import { expect, test } from "bun:test";
import {
  type AppRuntimeEffect,
  type AppRuntimeEvent,
  type AppRuntimeState,
  initialAppRuntimeState,
  transitionAppRuntimeState,
} from "./appRuntimeMachine";

function expectTransition(
  state: AppRuntimeState,
  event: AppRuntimeEvent,
  expected: {
    readonly effect: AppRuntimeEffect;
    readonly state: AppRuntimeState;
  },
): AppRuntimeState {
  const next = transitionAppRuntimeState(state, event);
  expect(next).toEqual({ changed: true, ...expected });
  return next.state;
}

test("transitionAppRuntimeState enforces Rust lifecycle order, stale generation rejection, switch, lock, and retry", () => {
  const s0 = initialAppRuntimeState(true);
  expect(s0).toEqual({ generation: 0, status: "locked" });

  const keyless = expectTransition(
    s0,
    { hasIdentity: false, type: "unlock" },
    { effect: "none", state: { generation: 0, status: "keyless" } },
  );
  const opening1 = expectTransition(
    keyless,
    { type: "identity-selected" },
    {
      effect: "open_engine",
      state: { generation: 1, status: "opening_engine" },
    },
  );

  // Identity switch mid-open bumps generation to 2 and rejects stale gen=1 open.
  const opening2 = expectTransition(
    opening1,
    { type: "identity-switched" },
    {
      effect: "open_engine",
      state: { generation: 2, status: "opening_engine" },
    },
  );

  const staleOpen = transitionAppRuntimeState(opening2, {
    generation: 1,
    type: "engine-opened",
  });
  expect(staleOpen.changed).toBe(false);
  expect(staleOpen.state).toBe(opening2);

  const restoring = expectTransition(
    opening2,
    { generation: 2, type: "engine-opened" },
    {
      effect: "restore_session",
      state: { generation: 2, status: "restoring_session" },
    },
  );
  const bootstrapping = expectTransition(
    restoring,
    { generation: 2, type: "session-restored" },
    {
      effect: "bootstrap_system",
      state: { generation: 2, status: "bootstrapping" },
    },
  );
  const failed = expectTransition(
    bootstrapping,
    { error: "bootstrap failed", generation: 2, type: "bootstrap-failed" },
    {
      effect: "close_engine",
      state: { error: "bootstrap failed", generation: 2, status: "error" },
    },
  );
  const retried = expectTransition(
    failed,
    { hasIdentity: true, type: "retry" },
    {
      effect: "open_engine",
      state: { generation: 3, status: "opening_engine" },
    },
  );

  const ready = expectTransition(
    transitionAppRuntimeState(
      transitionAppRuntimeState(retried, {
        generation: 3,
        type: "engine-opened",
      }).state,
      { generation: 3, type: "session-restored" },
    ).state,
    { generation: 3, type: "bootstrap-completed" },
    { effect: "none", state: { generation: 3, status: "ready" } },
  );

  expectTransition(
    ready,
    { type: "lock" },
    { effect: "close_engine", state: { generation: 4, status: "locked" } },
  );
});
