import type { EngineClient, EngineWasmSyncStatus } from "@tearleads/client-sdk";
import { act } from "@testing-library/react";
import { useEffect } from "react";
import { useIdentityEngineClient } from "../../src/providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../src/providers/sdk/TearleadsProvider";
import { observeIdentityLinkRuntime } from "./identityLinkFixtures";
import { getProxiedApiNetworkActivitySnapshot } from "./msw/server";

interface AppTestRuntimeSettleOptions {
  apiQuietMs?: number;
  intervalMs?: number;
  syncQuietMs?: number;
  timeoutMs?: number;
}

const DEFAULT_APP_TEST_RUNTIME_API_QUIET_MS = 25;
const DEFAULT_APP_TEST_RUNTIME_INTERVAL_MS = 10;
const DEFAULT_APP_TEST_RUNTIME_SYNC_QUIET_MS = 0;
const DEFAULT_APP_TEST_RUNTIME_TIMEOUT_MS = 500;
// React defers renders scheduled inside an async act scope until the scope
// exits, so one long scope can withhold a commit the runtime is waiting on.
const APP_TEST_RUNTIME_ACT_SLICE_MS = 250;
const APP_TEST_RUNTIME_QUIET_SLICE_MS = 50;

interface ActiveEngineObservation {
  mountCount: number;
  status: EngineWasmSyncStatus | null;
  readonly errors: AppTestSyncLaneError[];
  readonly unsubscribeError: () => void;
  readonly unsubscribeStatus: () => void;
}

const activeEngineClients = new Map<EngineClient, ActiveEngineObservation>();

export interface AppTestSyncLaneErrorBaseline {
  readonly errorCountsByClient: ReadonlyMap<EngineClient, number>;
}

interface AppTestSyncLaneError {
  readonly errorCount: number;
  readonly errorCountIncrease: number;
  readonly key: string;
  readonly label: string;
  readonly lastError: string | null;
  readonly lastFailedAt: string | null;
}

export function captureAppTestSyncLaneErrorBaseline(): AppTestSyncLaneErrorBaseline {
  const errorCountsByClient = new Map<EngineClient, number>();
  for (const [client, obs] of activeEngineClients.entries()) {
    errorCountsByClient.set(client, obs.errors.length);
  }
  return { errorCountsByClient };
}

export function listAppTestSyncLaneErrorsSince(
  baseline: AppTestSyncLaneErrorBaseline,
): AppTestSyncLaneError[] {
  const errors: AppTestSyncLaneError[] = [];
  for (const [client, obs] of activeEngineClients.entries()) {
    const startIndex = baseline.errorCountsByClient.get(client) ?? 0;
    for (let i = startIndex; i < obs.errors.length; i += 1) {
      const entry = obs.errors[i];
      if (entry) errors.push(entry);
    }
  }
  return errors;
}

function remainingTimeoutMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isEngineStatusBusy(status: EngineWasmSyncStatus | null): boolean {
  if (status?.lifecycle !== "active" || !status.authenticated) {
    return false;
  }
  if (status.primaryAttention !== null) {
    return false;
  }
  return (
    status.pendingHttpRequestId !== null ||
    status.rootRefreshInProgress === true ||
    status.pendingDocumentSyncs.length > 0 ||
    status.pendingAttachmentSyncs.length > 0
  );
}

function hasObservedEnginePendingWork(): boolean {
  for (const obs of activeEngineClients.values()) {
    if (isEngineStatusBusy(obs.status)) {
      return true;
    }
  }
  return false;
}

function reportSettleTimeout(phase: string): false {
  console.error(
    "App runtime settle timed out",
    JSON.stringify({
      phase,
      network: getProxiedApiNetworkActivitySnapshot(),
      engines: [...activeEngineClients.values()].map((obs) => obs.status),
    }),
  );
  return false;
}

async function waitForObservedEnginesToSettle(
  deadline: number,
  options: Required<
    Pick<AppTestRuntimeSettleOptions, "intervalMs" | "syncQuietMs">
  >,
): Promise<boolean> {
  if (activeEngineClients.size === 0) {
    return true;
  }
  let quietStartedAt = Date.now();
  while (Date.now() <= deadline) {
    if (!hasObservedEnginePendingWork()) {
      if (Date.now() - quietStartedAt >= options.syncQuietMs) {
        return true;
      }
    } else {
      quietStartedAt = Date.now();
    }
    await delay(options.intervalMs);
  }
  return false;
}

/**
 * Returns a function that tells for how long no request and no sync work has
 * been seen, or null while there is some.
 */
function observeAppTestRuntimeQuiet(): () => number | null {
  let lastCompletedRequestCount =
    getProxiedApiNetworkActivitySnapshot().completedRequestCount;
  let quietStartedAt = Date.now();
  return () => {
    const activity = getProxiedApiNetworkActivitySnapshot();
    if (
      activity.activeRequestCount === 0 &&
      activity.completedRequestCount === lastCompletedRequestCount &&
      !hasObservedEnginePendingWork()
    ) {
      return Date.now() - quietStartedAt;
    }
    lastCompletedRequestCount = activity.completedRequestCount;
    quietStartedAt = Date.now();
    return null;
  };
}

async function waitForAppTestRuntimeFinalDrain(input: {
  deadline: number;
  intervalMs: number;
  quietMs: number;
}): Promise<boolean> {
  const { deadline, intervalMs, quietMs } = input;
  const quietFor = observeAppTestRuntimeQuiet();

  while (Date.now() <= deadline) {
    if ((quietFor() ?? -1) >= quietMs) return true;
    await delay(intervalMs);
  }

  return false;
}

/**
 * Waits until there has been no request and no sync work for `quietMs`. The act
 * scopes are short, so what React commits meanwhile starts its work at once,
 * and the span is waited for once and not again after each commit.
 */
export async function waitForAppTestRuntimeQuiet(input: {
  readonly quietMs: number;
  readonly timeoutMs: number;
}): Promise<boolean> {
  const deadline = Date.now() + input.timeoutMs;
  const quietFor = observeAppTestRuntimeQuiet();
  const isQuiet = () => (quietFor() ?? -1) >= input.quietMs;
  while (Date.now() <= deadline) {
    await act(async () => {
      const sliceEnd = Date.now() + APP_TEST_RUNTIME_QUIET_SLICE_MS;
      while (Date.now() < sliceEnd && !isQuiet()) {
        await delay(DEFAULT_APP_TEST_RUNTIME_INTERVAL_MS);
      }
    });
    // Leaving the scope commits, which can start a request.
    if (isQuiet()) return true;
  }
  return reportSettleTimeout("quiet");
}

export function AppTestRuntimeScopeProbe() {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();

  useEffect(() => observeIdentityLinkRuntime(tearleads), [tearleads]);

  useEffect(() => {
    if (!engineClient) return;
    let obs = activeEngineClients.get(engineClient);
    if (!obs) {
      const errors: AppTestSyncLaneError[] = [];
      const created: ActiveEngineObservation = {
        errors,
        mountCount: 0,
        status: null,
        unsubscribeError: engineClient.onSyncError((message) => {
          errors.push({
            errorCount: errors.length + 1,
            errorCountIncrease: 1,
            key: "engine-sync",
            label: "Engine sync",
            lastError: message,
            lastFailedAt: new Date().toISOString(),
          });
        }),
        unsubscribeStatus: engineClient.onSyncStatus((status) => {
          created.status = status;
        }),
      };
      void engineClient
        .dispatch({ method: "syncStatus" })
        .then((res) => {
          if (res.kind === "syncStatus" && created.status === null) {
            created.status = res.status;
          }
        })
        .catch(() => undefined);
      activeEngineClients.set(engineClient, created);
      obs = created;
    }
    obs.mountCount += 1;
    return () => {
      const current = activeEngineClients.get(engineClient);
      if (!current) return;
      current.mountCount -= 1;
      if (current.mountCount <= 0) {
        current.unsubscribeStatus();
        current.unsubscribeError();
        activeEngineClients.delete(engineClient);
      }
    };
  }, [engineClient]);

  return null;
}

async function settleAppTestRuntime(
  options: AppTestRuntimeSettleOptions,
  reportTimeout: (phase: string) => false,
): Promise<boolean> {
  const apiQuietMs =
    options.apiQuietMs ?? DEFAULT_APP_TEST_RUNTIME_API_QUIET_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_APP_TEST_RUNTIME_INTERVAL_MS;
  const syncQuietMs =
    options.syncQuietMs ?? DEFAULT_APP_TEST_RUNTIME_SYNC_QUIET_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_APP_TEST_RUNTIME_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const syncOptions = { intervalMs, syncQuietMs };

  if (!(await waitForObservedEnginesToSettle(deadline, syncOptions))) {
    return reportTimeout("sync");
  }

  const settled = await waitForAppTestRuntimeFinalDrain({
    deadline,
    intervalMs,
    quietMs: apiQuietMs,
  });
  return settled || reportTimeout("final drain");
}

export function waitForAppTestRuntimeToSettle(
  options: AppTestRuntimeSettleOptions = {},
): Promise<boolean> {
  return settleAppTestRuntime(options, reportSettleTimeout);
}

/**
 * Settle in short act scopes so React commits between them. A single long
 * scope can hold the commit that ends pending work, such as Org Manager
 * clearing its mutation flag to release a deferred organization hint, and so
 * wait out the whole timeout.
 */
export async function settleAppTestRuntimeInAct(
  options: AppTestRuntimeSettleOptions = {},
): Promise<boolean> {
  const quietMs =
    (options.apiQuietMs ?? DEFAULT_APP_TEST_RUNTIME_API_QUIET_MS) +
    (options.syncQuietMs ?? DEFAULT_APP_TEST_RUNTIME_SYNC_QUIET_MS);
  const sliceMs = Math.max(APP_TEST_RUNTIME_ACT_SLICE_MS, 2 * quietMs);
  const deadline =
    Date.now() + (options.timeoutMs ?? DEFAULT_APP_TEST_RUNTIME_TIMEOUT_MS);
  while (true) {
    const remainingMs = remainingTimeoutMs(deadline);
    const finalSlice = remainingMs <= sliceMs;
    let settled = false;
    await act(async () => {
      settled = await settleAppTestRuntime(
        { ...options, timeoutMs: Math.min(remainingMs, sliceMs) },
        finalSlice ? reportSettleTimeout : () => false,
      );
    });
    if (settled || finalSlice) return settled;
  }
}
