import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createDomainScope,
  type EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createMockEngineClient } from "../../../test/helpers/engine/mockEngineClient";
import * as UseIdentityEngineClient from "../../providers/engine/useIdentityEngineClient";
import { useSyncLaneHolds } from "./useSyncLaneHolds";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const NO_PAUSES: ReadonlySet<string> = new Set();

function setupHolds(
  initialSyncStatus: Partial<EngineWasmSyncStatus>,
  reconnectGraceMs?: number,
) {
  const domainScope = createDomainScope();
  const mockEngine = createMockEngineClient({ initialSyncStatus });
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
  );
  const holds = renderHook(
    ({ online }: { online: boolean }) =>
      useSyncLaneHolds({
        activityDelays: { enterMs: 20, exitMs: 20 },
        dbReady: true,
        domainScope,
        online,
        pausedOrganizationIds: NO_PAUSES,
        ...(reconnectGraceMs !== undefined ? { reconnectGraceMs } : {}),
        writeOrganizationIds: [],
      }),
    { initialProps: { online: true } },
  );
  return { holds, mockEngine };
}

test("a running lane shows as held activity and a failing one as a failure", async () => {
  const { holds, mockEngine } = setupHolds({
    rootRefreshInProgress: true,
    treeReady: false,
  });

  await waitFor(() => expect(holds.result.current.lanes.running).toBe(1));
  await waitFor(() => expect(holds.result.current.syncActive).toBe(true));

  await act(async () => {
    mockEngine.emitSyncStatus({
      primaryAttention: "Sync failed (500)",
      rootRefreshInProgress: false,
      treeReady: false,
    });
  });
  await waitFor(() =>
    expect(holds.result.current.lanes).toEqual({
      failed: 1,
      firstError: "Sync failed (500)",
      running: 1,
    }),
  );

  // Offline, the same lanes are neither activity nor failures.
  holds.rerender({ online: false });
  expect(holds.result.current.lanes).toEqual({
    failed: 0,
    firstError: null,
    running: 0,
  });

  await act(async () => {
    mockEngine.emitSyncStatus({
      primaryAttention: null,
      rootRefreshInProgress: false,
      treeReady: true,
    });
  });
  holds.rerender({ online: true });
  await waitFor(() => expect(holds.result.current.syncActive).toBe(false));
});

test("a publish that changes no count keeps the same lane summary", async () => {
  const { holds, mockEngine } = setupHolds({
    rootRefreshInProgress: true,
    treeReady: false,
  });
  await waitFor(() => expect(holds.result.current.lanes.running).toBe(1));
  const before = holds.result.current.lanes;

  // Repeated sync status emissions with unchanged counts preserve summary identity.
  await act(async () => {
    mockEngine.emitSyncStatus({
      rootRefreshInProgress: true,
      treeReady: false,
    });
    mockEngine.emitSyncStatus({
      rootRefreshInProgress: true,
      treeReady: false,
    });
    await Promise.resolve();
  });
  expect(holds.result.current.lanes).toBe(before);
});

test("quiet transient retries escalate to reconnecting after graceMs without raising lane failures", async () => {
  const { holds, mockEngine } = setupHolds(
    { lastLaneErrors: {}, primaryAttention: null, treeReady: true },
    35,
  );
  expect(holds.result.current.reconnecting).toBe(false);
  expect(holds.result.current.lanes.failed).toBe(0);

  await act(async () => {
    mockEngine.emitSyncStatus({
      lastLaneErrors: {
        "struct:intents": "HTTP 503 (None): service unavailable",
      },
      primaryAttention: null,
      treeReady: true,
    });
  });
  // Inside grace window: no hard failure and not yet reconnecting.
  expect(holds.result.current.lanes.failed).toBe(0);
  expect(holds.result.current.reconnecting).toBe(false);

  await waitFor(() => expect(holds.result.current.reconnecting).toBe(true));
  expect(holds.result.current.lanes.failed).toBe(0);

  // Going offline immediately clears reconnecting.
  holds.rerender({ online: false });
  await waitFor(() => expect(holds.result.current.reconnecting).toBe(false));

  // Coming back online while still retrying restarts the grace window.
  holds.rerender({ online: true });
  expect(holds.result.current.reconnecting).toBe(false);
  await waitFor(() => expect(holds.result.current.reconnecting).toBe(true));

  // Recovery clears reconnecting immediately.
  await act(async () => {
    mockEngine.emitSyncStatus({
      lastLaneErrors: {},
      primaryAttention: null,
      treeReady: true,
    });
  });
  await waitFor(() => expect(holds.result.current.reconnecting).toBe(false));

  // Host sign-in required surfaces as a non-reconnecting lane failure rather
  // than reading as green synced when the tree is ready.
  await act(async () => {
    mockEngine.emitSyncStatus({
      lastLaneErrors: { "struct:intents": "HTTP 401 (None): unauthorized" },
      primaryAttention: null,
      sessionStanding: "sign_in_required",
      treeReady: true,
    });
  });
  await waitFor(() =>
    expect(holds.result.current.lanes).toEqual({
      failed: 1,
      firstError: "Sign-in required to resume syncing",
      running: 0,
    }),
  );
  expect(holds.result.current.reconnecting).toBe(false);
});
