import { afterEach, expect, mock, test } from "bun:test";
import type {
  OrganizationMembership,
  ReconciliationService,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import { SHARED_WITH_ME_LABELS } from "../labels";
import { useSharedWithMeRefresh } from "./useSharedWithMeRefresh";

type ReconcileRootOptions = Parameters<
  ReconciliationService["reconcileRootContainersNow"]
>[0];

afterEach(cleanup);

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly reject: (error: unknown) => void;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

test("refreshes memberships, reconciles root containers with freshListing, and advances name revision", async () => {
  const order: string[] = [];
  const membershipsGate = deferred<OrganizationMembership[] | null>();
  const reconcileGate = deferred<void>();
  let receivedOptions: ReconcileRootOptions;

  const refreshMemberships = mock(() => {
    order.push("memberships");
    return membershipsGate.promise;
  });
  const reconcileRootContainersNow = mock((options?: ReconcileRootOptions) => {
    order.push("reconcile");
    receivedOptions = options;
    return reconcileGate.promise;
  });
  const logError = mock(() => undefined);

  const { result } = renderHook(() =>
    useSharedWithMeRefresh({
      canReachServer: true,
      logError,
      reconciler: { reconcileRootContainersNow },
      refreshMemberships,
      scopeKey: "scope-a",
    }),
  );

  expect(result.current.isRefreshing).toBe(false);
  expect(result.current.namesRefreshRevision).toBe(0);
  expect(result.current.refreshError).toBeNull();

  let firstRun: Promise<void> = Promise.resolve();
  let duplicateRun: Promise<void> = Promise.resolve();
  act(() => {
    firstRun = result.current.refresh();
    duplicateRun = result.current.refresh();
  });
  expect(result.current.isRefreshing).toBe(true);
  expect(refreshMemberships).toHaveBeenCalledTimes(1);
  expect(reconcileRootContainersNow).toHaveBeenCalledTimes(0);

  await act(async () => {
    membershipsGate.resolve([]);
    await Promise.resolve();
  });
  expect(order).toEqual(["memberships", "reconcile"]);
  expect(receivedOptions?.freshListing).toBe(true);
  expect(receivedOptions?.signal).toBeInstanceOf(AbortSignal);
  expect(result.current.isRefreshing).toBe(true);

  await act(async () => {
    reconcileGate.resolve();
    await Promise.all([firstRun, duplicateRun]);
  });

  expect(result.current.isRefreshing).toBe(false);
  expect(result.current.refreshError).toBeNull();
  expect(result.current.namesRefreshRevision).toBe(1);
  expect(logError).toHaveBeenCalledTimes(0);
});

test("cancelling during memberships skips reconciliation and ignores late settlement", async () => {
  const membershipsGate = deferred<OrganizationMembership[] | null>();
  const reconcileRootContainersNow = mock(() => Promise.resolve());
  const logError = mock(() => undefined);

  const { result } = renderHook(() =>
    useSharedWithMeRefresh({
      canReachServer: true,
      logError,
      reconciler: { reconcileRootContainersNow },
      refreshMemberships: () => membershipsGate.promise,
      scopeKey: "scope-a",
    }),
  );

  let run: Promise<void> = Promise.resolve();
  act(() => {
    run = result.current.refresh();
  });
  expect(result.current.isRefreshing).toBe(true);

  act(() => {
    result.current.cancelRefresh();
  });
  expect(result.current.isRefreshing).toBe(false);

  await act(async () => {
    membershipsGate.reject(new Error("late failure"));
    await run;
  });

  expect(reconcileRootContainersNow).toHaveBeenCalledTimes(0);
  expect(result.current.refreshError).toBeNull();
  expect(result.current.namesRefreshRevision).toBe(0);
  expect(logError).toHaveBeenCalledTimes(0);
});

test("cancelling during root reconciliation aborts the signal and clears refreshing immediately", async () => {
  let capturedSignal: AbortSignal | undefined;
  const reconcileRootContainersNow = mock(
    (options?: ReconcileRootOptions) =>
      new Promise<void>((_resolve, reject) => {
        capturedSignal = options?.signal;
        options?.signal?.addEventListener(
          "abort",
          () => reject(options.signal?.reason),
          { once: true },
        );
      }),
  );

  const { result } = renderHook(() =>
    useSharedWithMeRefresh({
      canReachServer: true,
      logError: () => undefined,
      reconciler: { reconcileRootContainersNow },
      refreshMemberships: async () => [],
      scopeKey: "scope-a",
    }),
  );

  let run: Promise<void> = Promise.resolve();
  await act(async () => {
    run = result.current.refresh();
    await Promise.resolve();
  });
  expect(result.current.isRefreshing).toBe(true);
  expect(capturedSignal?.aborted).toBe(false);

  await act(async () => {
    result.current.cancelRefresh();
    await run;
  });

  expect(capturedSignal?.aborted).toBe(true);
  expect(result.current.isRefreshing).toBe(false);
  expect(result.current.refreshError).toBeNull();
});

test("switching scope aborts the previous refresh, resets errors, and ignores stale failures", async () => {
  const firstReconcile = deferred<void>();
  let firstSignal: AbortSignal | undefined;
  const logError = mock(() => undefined);

  const { rerender, result } = renderHook(
    ({ scopeKey }: { scopeKey: string }) =>
      useSharedWithMeRefresh({
        canReachServer: true,
        logError,
        reconciler: {
          reconcileRootContainersNow: (options) => {
            firstSignal ??= options?.signal;
            return firstReconcile.promise;
          },
        },
        refreshMemberships: async () => [],
        scopeKey,
      }),
    { initialProps: { scopeKey: "scope-a" } },
  );

  let run: Promise<void> = Promise.resolve();
  await act(async () => {
    run = result.current.refresh();
    await Promise.resolve();
  });
  expect(result.current.isRefreshing).toBe(true);

  rerender({ scopeKey: "scope-b" });
  expect(firstSignal?.aborted).toBe(true);
  expect(result.current.isRefreshing).toBe(false);
  expect(result.current.refreshError).toBeNull();

  await act(async () => {
    firstReconcile.reject(new Error("old scope error"));
    await run;
  });

  expect(result.current.refreshError).toBeNull();
  expect(logError).toHaveBeenCalledTimes(0);
});

test("reports a failure when online reconciliation throws or memberships return null, and clears it on retry", async () => {
  let shouldFail = true;
  const logError = mock(() => undefined);
  const reconcileRootContainersNow = mock(async () => {
    if (shouldFail) {
      throw new Error("Container tree listing was unavailable");
    }
  });

  const { result } = renderHook(() =>
    useSharedWithMeRefresh({
      canReachServer: true,
      logError,
      reconciler: { reconcileRootContainersNow },
      refreshMemberships: async () => [],
      scopeKey: "scope-a",
    }),
  );

  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.refreshError).toBe(SHARED_WITH_ME_LABELS.refreshFailed);
  expect(logError).toHaveBeenCalledTimes(1);

  shouldFail = false;
  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.refreshError).toBeNull();
});

test("reports null memberships as a failure only while online and ignores database teardown errors", async () => {
  let canReachServer = true;
  let throwDbClosed = false;
  const logError = mock(() => undefined);
  const reconcileRootContainersNow = mock(async () => {
    if (throwDbClosed) {
      throw new Error("Database worker client has been destroyed.");
    }
  });

  const { rerender, result } = renderHook(() =>
    useSharedWithMeRefresh({
      canReachServer,
      logError,
      reconciler: { reconcileRootContainersNow },
      refreshMemberships: async () => null,
      scopeKey: "scope-a",
    }),
  );

  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.refreshError).toBe(SHARED_WITH_ME_LABELS.refreshFailed);
  expect(reconcileRootContainersNow).toHaveBeenCalledTimes(1);

  // Offline: null memberships is expected, not an error.
  canReachServer = false;
  rerender();
  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.refreshError).toBeNull();

  // Database teardown error while online settles to idle without reporting.
  canReachServer = true;
  throwDbClosed = true;
  rerender();
  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.refreshError).toBeNull();
  expect(logError).toHaveBeenCalledTimes(0);
});

test("unmounting during a refresh aborts the signal and ignores late settlement", async () => {
  const reconcileGate = deferred<void>();
  let capturedSignal: AbortSignal | undefined;
  const logError = mock(() => undefined);

  const view = renderHook(() =>
    useSharedWithMeRefresh({
      canReachServer: true,
      logError,
      reconciler: {
        reconcileRootContainersNow: (options?: ReconcileRootOptions) => {
          capturedSignal = options?.signal;
          return reconcileGate.promise;
        },
      },
      refreshMemberships: async () => [],
      scopeKey: "scope-a",
    }),
  );

  let run: Promise<void> = Promise.resolve();
  await act(async () => {
    run = view.result.current.refresh();
    await Promise.resolve();
  });
  expect(capturedSignal?.aborted).toBe(false);

  view.unmount();
  expect(capturedSignal?.aborted).toBe(true);

  await act(async () => {
    reconcileGate.reject(new Error("late failure after unmount"));
    await run;
  });

  expect(logError).toHaveBeenCalledTimes(0);
});
