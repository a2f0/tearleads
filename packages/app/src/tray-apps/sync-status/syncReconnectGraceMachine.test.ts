import { afterEach, expect, jest, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  IDLE_SYNC_RECONNECT_GRACE,
  isSyncReconnecting,
  transitionSyncReconnectGrace,
} from "./syncReconnectGraceMachine";
import { useSyncReconnectGrace } from "./useSyncReconnectGrace";

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

test("transitions cleanly through idle -> grace -> reconnecting -> idle and preserves identity on no-ops", () => {
  const idle = IDLE_SYNC_RECONNECT_GRACE;
  expect(isSyncReconnecting(idle)).toBe(false);
  expect(
    transitionSyncReconnectGrace(idle, {
      retrying: false,
      type: "retrying-changed",
    }),
  ).toBe(idle);
  expect(transitionSyncReconnectGrace(idle, { type: "grace-elapsed" })).toBe(
    idle,
  );

  const grace = transitionSyncReconnectGrace(idle, {
    retrying: true,
    type: "retrying-changed",
  });
  expect(grace).toEqual({ status: "grace" });
  expect(isSyncReconnecting(grace)).toBe(false);
  expect(
    transitionSyncReconnectGrace(grace, {
      retrying: true,
      type: "retrying-changed",
    }),
  ).toBe(grace);

  // Settling inside grace cancels escalation without entering reconnecting.
  expect(
    transitionSyncReconnectGrace(grace, {
      retrying: false,
      type: "retrying-changed",
    }),
  ).toBe(idle);

  // Outlasting grace enters reconnecting.
  const reconnecting = transitionSyncReconnectGrace(grace, {
    type: "grace-elapsed",
  });
  expect(reconnecting).toEqual({ status: "reconnecting" });
  expect(isSyncReconnecting(reconnecting)).toBe(true);
  expect(
    transitionSyncReconnectGrace(reconnecting, {
      retrying: true,
      type: "retrying-changed",
    }),
  ).toBe(reconnecting);
  expect(
    transitionSyncReconnectGrace(reconnecting, { type: "grace-elapsed" }),
  ).toBe(reconnecting);

  // Settling leaves reconnecting immediately.
  expect(
    transitionSyncReconnectGrace(reconnecting, {
      retrying: false,
      type: "retrying-changed",
    }),
  ).toBe(idle);
});

async function waitMs(ms: number): Promise<void> {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

test("useSyncReconnectGrace stays quiet during a brief blip and escalates after graceMs", async () => {
  jest.useFakeTimers();
  const { rerender, result } = renderHook(
    ({ retrying }: { retrying: boolean }) =>
      useSyncReconnectGrace(retrying, 40),
    { initialProps: { retrying: false } },
  );
  expect(result.current).toBe(false);

  // Brief retry clears before graceMs expires -> never enters reconnecting.
  rerender({ retrying: true });
  await waitMs(15);
  expect(result.current).toBe(false);
  rerender({ retrying: false });
  await waitMs(45);
  expect(result.current).toBe(false);

  // Sustained retry past graceMs -> escalates to reconnecting, then clears immediately.
  rerender({ retrying: true });
  await waitMs(15);
  expect(result.current).toBe(false);
  await waitMs(45);
  expect(result.current).toBe(true);

  rerender({ retrying: false });
  expect(result.current).toBe(false);
});
