import { afterEach, expect, jest, mock, spyOn, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  createMockEngineClient,
  createReadyEngineSyncStatus,
} from "../../../../test/helpers/mockEngineClient";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import type { DataUsageRefreshOptions } from "../refresh";
import {
  createDataUsageSyncSettleController,
  hasPendingEngineSyncWork,
  refreshDataUsageOnEntry,
  useOrgManagerDataUsageRefreshEffect,
} from "./useOrgManagerDataUsageRefreshEffect";

const spies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  for (const spy of spies.splice(0)) spy.mockRestore();
});

test("usage entry paints local data before reconciling once", async () => {
  let resolveLocal = () => {};
  const local = new Promise<void>((resolve) => {
    resolveLocal = resolve;
  });
  const refreshDataUsage = mock(async (options = {}) => {
    if (Reflect.get(options, "localOnly") === true) {
      await local;
    }
  });

  const entry = refreshDataUsageOnEntry({
    cancelled: () => false,
    readPending: () => false,
    refreshDataUsage,
  });
  await Promise.resolve();
  expect(refreshDataUsage).toHaveBeenCalledTimes(1);
  expect(refreshDataUsage.mock.calls[0]?.[0]).toEqual({
    clearError: false,
    localOnly: true,
    manageLoading: false,
  });

  resolveLocal();
  await entry;
  expect(refreshDataUsage).toHaveBeenCalledTimes(2);
  expect(refreshDataUsage.mock.calls[1]?.[0]).toEqual({
    clearError: true,
    manageLoading: false,
  });
});

test("usage entry does not reconcile after the view leaves", async () => {
  let cancelled = false;
  const refreshDataUsage = mock(async () => {
    cancelled = true;
  });

  await refreshDataUsageOnEntry({
    cancelled: () => cancelled,
    readPending: () => false,
    refreshDataUsage,
  });

  expect(refreshDataUsage).toHaveBeenCalledTimes(1);
});

test("usage entry lets pending sync own the remote reconcile", async () => {
  const refreshDataUsage = mock(
    async (_options?: DataUsageRefreshOptions) => {},
  );

  await refreshDataUsageOnEntry({
    cancelled: () => false,
    readPending: () => true,
    refreshDataUsage,
  });

  expect(refreshDataUsage).toHaveBeenCalledTimes(1);
  expect(refreshDataUsage.mock.calls[0]?.[0]).toEqual({
    clearError: false,
    localOnly: true,
    manageLoading: false,
  });
});

test("usage entry rechecks pending sync after painting local data", async () => {
  let pending = false;
  let resolveLocal = () => {};
  const local = new Promise<void>((resolve) => {
    resolveLocal = resolve;
  });
  const refreshDataUsage = mock(async (options = {}) => {
    if (Reflect.get(options, "localOnly") === true) {
      await local;
    }
  });

  const entry = refreshDataUsageOnEntry({
    cancelled: () => false,
    readPending: () => pending,
    refreshDataUsage,
  });
  await Promise.resolve();
  pending = true;
  resolveLocal();
  await entry;

  expect(refreshDataUsage).toHaveBeenCalledTimes(1);
});

test("usage settle quiet window cancels on resumed work and rechecks pending", () => {
  let pending = false;
  let scheduled: (() => void) | undefined;
  const cancellations: number[] = [];
  const settled = mock(() => {});
  const controller = createDataUsageSyncSettleController({
    onSettled: settled,
    readPending: () => pending,
    schedule: (callback, delayMs) => {
      expect(delayMs).toBe(100);
      scheduled = callback;
      return () => {
        cancellations.push(delayMs);
      };
    },
  });

  pending = true;
  controller.observe(pending);
  pending = false;
  controller.observe(pending);
  expect(scheduled).toBeDefined();

  pending = true;
  controller.observe(pending);
  expect(cancellations).toEqual([100]);
  scheduled?.();
  expect(settled).not.toHaveBeenCalled();

  pending = false;
  controller.observe(pending);
  pending = true;
  scheduled?.();
  expect(settled).not.toHaveBeenCalled();

  controller.observe(pending);
  pending = false;
  controller.observe(pending);
  controller.dispose();
  expect(cancellations).toEqual([100, 100]);
});

test("hasPendingEngineSyncWork ignores foreground-only requests like syncDataUsage", () => {
  expect(
    hasPendingEngineSyncWork(
      createReadyEngineSyncStatus({
        activeForegroundWorkflowIds: [42],
        activeHttpRequestIds: [42],
        pendingHttpRequestId: 42,
      }),
    ),
  ).toBe(false);

  expect(
    hasPendingEngineSyncWork(
      createReadyEngineSyncStatus({
        activeForegroundWorkflowIds: [42],
        activeHttpRequestIds: [42, 43],
        pendingHttpRequestId: 42,
      }),
    ),
  ).toBe(true);

  expect(
    hasPendingEngineSyncWork(
      createReadyEngineSyncStatus({ discoveryHttpInFlight: true }),
    ),
  ).toBe(true);
  expect(
    hasPendingEngineSyncWork(
      createReadyEngineSyncStatus({
        authenticated: false,
        activeHttpRequestIds: [43],
        pendingHttpRequestId: 43,
      }),
    ),
  ).toBe(false);
});

test("completing a foreground data-usage request does not self-trigger another refresh", async () => {
  jest.useFakeTimers();
  const mockEngine = createMockEngineClient({
    initialSyncStatus: createReadyEngineSyncStatus(),
  });
  spies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      mockEngine.client,
    ),
  );
  const refreshDataUsage = mock(async (options?: DataUsageRefreshOptions) => {
    if (options?.localOnly) return;
    // Simulate syncDataUsage occupying a foreground HTTP slot, then finishing.
    mockEngine.emitSyncStatus(
      createReadyEngineSyncStatus({
        activeForegroundWorkflowIds: [99],
        activeHttpRequestIds: [99],
        pendingHttpRequestId: 99,
      }),
    );
    mockEngine.emitSyncStatus(createReadyEngineSyncStatus());
  });

  renderHook(() =>
    useOrgManagerDataUsageRefreshEffect({
      enabled: true,
      refreshDataUsage,
      visible: true,
    }),
  );

  // Wait past the 100ms settle quiet window to verify no recursive refresh fires.
  await act(async () => {
    await jest.advanceTimersByTimeAsync(160);
  });
  // Entry paints local data once and reconciles remotely once — no self-loop.
  expect(refreshDataUsage).toHaveBeenCalledTimes(2);

  // Real background work settling still triggers one remote reconcile.
  await act(async () => {
    mockEngine.emitSyncStatus(
      createReadyEngineSyncStatus({
        activeForegroundWorkflowIds: [],
        activeHttpRequestIds: [100],
        pendingHttpRequestId: 100,
      }),
    );
    mockEngine.emitSyncStatus(createReadyEngineSyncStatus());
    await jest.advanceTimersByTimeAsync(160);
  });
  expect(refreshDataUsage).toHaveBeenCalledTimes(3);
});
