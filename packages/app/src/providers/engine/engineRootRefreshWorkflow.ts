import type { EngineClient, EngineWasmSyncStatus } from "@tearleads/client-sdk";
import type { EngineWasmRefreshRootLaneOptions } from "@tearleads/core/engine-wasm";
import type { EngineRemoteWorkflowOptions } from "./engineRemoteWorkflow";

const DEFAULT_ROOT_REFRESH_TIMEOUT_MS = 30_000;

interface RootRefreshTracker {
  sawInProgress: boolean;
}

function isRootListingConfirmedAfter(
  status: EngineWasmSyncStatus,
  baselineGeneration: number,
): boolean {
  return (
    status.rootRefreshInProgress !== true &&
    status.rootListingConfirmed === true &&
    (status.rootListingConfirmedGeneration ?? 0) > baselineGeneration
  );
}

function advanceRootRefreshTracker(
  tracker: RootRefreshTracker,
  status: EngineWasmSyncStatus,
  baselineGeneration: number,
): boolean | null {
  if (status.lifecycle === "logged_out") return false;
  if (isRootListingConfirmedAfter(status, baselineGeneration)) return true;
  if (status.rootRefreshInProgress === true) {
    tracker.sawInProgress = true;
    return null;
  }
  return tracker.sawInProgress && status.rootRefreshInProgress === false
    ? false
    : null;
}

function replayStatusesAfterIndex(
  statuses: ReadonlyArray<EngineWasmSyncStatus>,
  startIndex: number,
  baselineGeneration: number,
  tracker: RootRefreshTracker,
): boolean | null {
  for (let i = startIndex; i < statuses.length; i += 1) {
    const status = statuses[i];
    if (!status) continue;
    const settled = advanceRootRefreshTracker(
      tracker,
      status,
      baselineGeneration,
    );
    if (settled !== null) return settled;
  }
  return null;
}

function settleBufferedRootRefresh(
  bufferedStatuses: ReadonlyArray<EngineWasmSyncStatus>,
  dispatchedStatus: EngineWasmSyncStatus,
  baselineGeneration: number,
  tracker: RootRefreshTracker,
): boolean | null {
  if (dispatchedStatus.lifecycle === "logged_out") return false;
  // `baselineGeneration` already incorporates `dispatchedStatus`'s
  // `rootListingConfirmedGeneration`, which is monotonic, so only a status
  // emitted AFTER `syncRefreshRootLane` started can advance strictly past it.
  if (
    isRootListingConfirmedAfter(dispatchedStatus, baselineGeneration) ||
    bufferedStatuses.some((s) =>
      isRootListingConfirmedAfter(s, baselineGeneration),
    )
  ) {
    return true;
  }
  if (dispatchedStatus.rootRefreshInProgress === true) {
    tracker.sawInProgress = true;
    const dispatchedIndex = bufferedStatuses.findLastIndex(
      (s) =>
        s === dispatchedStatus ||
        (s.rootRefreshInProgress === true &&
          dispatchedStatus.pendingHttpRequestId !== null &&
          s.pendingHttpRequestId === dispatchedStatus.pendingHttpRequestId),
    );
    return dispatchedIndex >= 0
      ? replayStatusesAfterIndex(
          bufferedStatuses,
          dispatchedIndex + 1,
          baselineGeneration,
          tracker,
        )
      : null;
  }
  return dispatchedStatus.rootRefreshInProgress === false ? false : null;
}

async function readRootRefreshBaseline(
  client: EngineClient,
  bufferedStatuses: EngineWasmSyncStatus[],
): Promise<number | null> {
  const initial = await client
    .dispatch({ method: "syncStatus" })
    .catch(() => null);
  if (!initial) return null;
  let gen =
    initial.kind === "syncStatus"
      ? (initial.status.rootListingConfirmedGeneration ?? 0)
      : 0;
  for (const s of bufferedStatuses) {
    gen = Math.max(gen, s.rootListingConfirmedGeneration ?? 0);
  }
  bufferedStatuses.length = 0;
  return gen;
}

function buildRefreshRootLaneOptions(
  options?: EngineWasmRefreshRootLaneOptions,
): EngineWasmRefreshRootLaneOptions {
  return {
    ...(options?.confirmRootChildListing !== undefined
      ? { confirmRootChildListing: options.confirmRootChildListing }
      : {}),
    ...(options?.includeActiveRootChildLane !== undefined
      ? { includeActiveRootChildLane: options.includeActiveRootChildLane }
      : {}),
    ...(options?.organizationId !== undefined
      ? { organizationId: options.organizationId }
      : {}),
  };
}

function awaitPendingRootRefresh(input: {
  readonly registerResolver: (
    resolver: ((confirmed: boolean) => void) | null,
  ) => void;
  readonly signal: AbortSignal | undefined;
  readonly timeoutMs: number;
  readonly unsubscribe: () => void;
}): Promise<boolean> {
  const { registerResolver, signal, timeoutMs, unsubscribe } = input;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      registerResolver(null);
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(confirmed);
    };
    const onAbort = () => finish(false);
    if (signal?.aborted) {
      finish(false);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(false), timeoutMs);
    registerResolver(finish);
  });
}

export async function runEngineRefreshRootLane(
  client: EngineClient,
  options?: EngineWasmRefreshRootLaneOptions & EngineRemoteWorkflowOptions,
): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ROOT_REFRESH_TIMEOUT_MS;
  const signal = options?.signal;
  if (signal?.aborted) return false;
  const bufferedStatuses: EngineWasmSyncStatus[] = [];
  const tracker: RootRefreshTracker = { sawInProgress: false };
  let dispatchReturned = false;
  let baselineGeneration = 0;
  let resolvePending: ((confirmed: boolean) => void) | null = null;
  const unsubscribe = client.onSyncStatus((status) => {
    if (dispatchReturned && resolvePending) {
      const settled = advanceRootRefreshTracker(
        tracker,
        status,
        baselineGeneration,
      );
      if (settled !== null) {
        const resolve = resolvePending;
        resolvePending = null;
        resolve(settled);
      }
      return;
    }
    bufferedStatuses.push(status);
  });
  const baseline = await readRootRefreshBaseline(client, bufferedStatuses);
  if (baseline === null || signal?.aborted) {
    unsubscribe();
    return false;
  }
  baselineGeneration = baseline;
  const dispatched = await client
    .dispatch({
      method: "syncRefreshRootLane",
      options: buildRefreshRootLaneOptions(options),
    })
    .catch(() => null);
  if (dispatched?.kind !== "syncStatus") {
    unsubscribe();
    return false;
  }
  if (dispatched.status.rootRefreshInProgress === true) {
    baselineGeneration = Math.max(
      baselineGeneration,
      dispatched.status.rootListingConfirmedGeneration ?? 0,
    );
  }
  dispatchReturned = true;
  const immediate = settleBufferedRootRefresh(
    bufferedStatuses,
    dispatched.status,
    baselineGeneration,
    tracker,
  );
  if (immediate !== null) {
    unsubscribe();
    return immediate;
  }
  return awaitPendingRootRefresh({
    registerResolver: (resolver) => {
      resolvePending = resolver;
    },
    signal,
    timeoutMs,
    unsubscribe,
  });
}
