import type { EngineClient, EngineWasmSyncStatus } from "@tearleads/client-sdk";
import type {
  EngineDeleteContainerResult,
  EnginePurgeContainerResult,
  EngineRemoteContainerMutationInput,
  EngineWasmContainerProjectionItem,
  EngineWasmRefreshRootLaneOptions,
  EngineWasmRemoteWorkflowKind,
  EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import {
  dispatchAndAwaitWorkflowResult,
  EngineRemoteWorkflowError,
  type EngineRemoteWorkflowOptions,
  enqueueClientWorkflow,
  runTypedRemoteWorkflow,
} from "./engineRemoteWorkflow";
import {
  awaitWorkflowCompletion,
  extractStartedWorkflowId,
  findMatchingBufferedResult,
  isEngineSyncHttpBusyError,
  isFreshWorkflowResult,
  recordConsumedWorkflowRequestId,
  waitForHttpSlotFree,
} from "./engineRemoteWorkflowMatch";

const DEFAULT_CONTAINER_WORKFLOW_TIMEOUT_MS = 30_000;
const consumedDeletePurgeIdsByClient = new WeakMap<EngineClient, Set<number>>();

type ContainerProjectionsWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: "containerProjectionsQuery" }
>;

type ContainerDeletePurgeWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: EngineWasmRemoteWorkflowKind }
>;

export type ContainerDeletePurgeOperation =
  | "deleteContainer"
  | "emptyTrash"
  | "purgeContainer";

export function runEngineRemoteContainerMutation(
  client: EngineClient,
  input: EngineRemoteContainerMutationInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return runTypedRemoteWorkflow(
    client,
    "remoteContainerMutation",
    { input, method: "remoteContainerMutation" },
    input.operation,
    input.claimToken,
    options,
  );
}

export function runEngineSyncQueryContainerProjections(
  client: EngineClient,
  containerIds: ReadonlyArray<string>,
  includeMetadataDocument = false,
  options?: EngineRemoteWorkflowOptions,
): Promise<ReadonlyArray<EngineWasmContainerProjectionItem>> {
  return enqueueClientWorkflow(
    client,
    async () => {
      const result =
        await dispatchAndAwaitWorkflowResult<ContainerProjectionsWorkflowResult>(
          {
            client,
            command: {
              containerIds,
              includeMetadataDocument,
              method: "syncQueryContainerProjections",
            },
            match: (wf, expectedId): wf is ContainerProjectionsWorkflowResult =>
              wf.kind === "containerProjectionsQuery" &&
              (expectedId === null || wf.requestId === expectedId),
            operationLabel: "syncQueryContainerProjections",
            signal: options?.signal,
            timeoutMs: options?.timeoutMs,
          },
        );
      if (!result.ok) {
        throw new EngineRemoteWorkflowError(result.error, {
          operation: "syncQueryContainerProjections",
        });
      }
      return result.results;
    },
    options?.signal,
  );
}

type DeletePurgeCommand =
  | {
      readonly containerId: string;
      readonly method: "deleteContainer";
      readonly requiredAncestorId?: string;
    }
  | { readonly containerId: string; readonly method: "purgeContainer" }
  | { readonly method: "emptyTrash"; readonly trashContainerId: string };

type DeletePurgeOutcome =
  | {
      readonly mode: "local";
      readonly result:
        | Extract<EngineDeleteContainerResult, { readonly mode: "local" }>
        | Extract<EnginePurgeContainerResult, { readonly mode: "local" }>;
    }
  | {
      readonly data: Readonly<Record<string, unknown>>;
      readonly mode: "remote";
    };

function acceptDeletePurgeWorkflowResult(
  client: EngineClient,
  operation: ContainerDeletePurgeOperation,
  wf: ContainerDeletePurgeWorkflowResult,
): DeletePurgeOutcome {
  recordConsumedWorkflowRequestId(
    consumedDeletePurgeIdsByClient,
    client,
    wf.requestId,
  );
  if (!wf.ok) {
    throw new EngineRemoteWorkflowError(wf.error, {
      errorCode: wf.errorCode ?? null,
      operation,
      serverMayHaveCommitted: wf.serverMayHaveCommitted ?? false,
      status: wf.status ?? null,
    });
  }
  return { data: wf.data, mode: "remote" };
}

function findImmediateDeletePurgeResult(input: {
  readonly bufferedStatuses: ReadonlyArray<EngineWasmSyncStatus>;
  readonly consumedIds: ReadonlySet<number> | null;
  readonly expectedWorkflowId: number | null;
  readonly match: (
    wf: EngineWasmSyncWorkflowResult,
    expectedId: number | null,
  ) => wf is ContainerDeletePurgeWorkflowResult;
  readonly syncStatus: EngineWasmSyncStatus;
}): ContainerDeletePurgeWorkflowResult | null {
  const {
    bufferedStatuses,
    consumedIds,
    expectedWorkflowId,
    match,
    syncStatus,
  } = input;
  if (
    expectedWorkflowId === null &&
    syncStatus.pendingHttpRequestId === null &&
    syncStatus.lastWorkflowResult &&
    isFreshWorkflowResult(syncStatus.lastWorkflowResult, null, consumedIds) &&
    match(syncStatus.lastWorkflowResult, null)
  ) {
    return syncStatus.lastWorkflowResult;
  }
  return findMatchingBufferedResult(
    bufferedStatuses,
    expectedWorkflowId,
    consumedIds,
    match,
  );
}

async function runSingleDeletePurgeAttempt(input: {
  readonly client: EngineClient;
  readonly command: DeletePurgeCommand;
  readonly operation: ContainerDeletePurgeOperation;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs: number;
}): Promise<DeletePurgeOutcome> {
  const { client, command, operation, signal, timeoutMs } = input;
  const consumedIds = consumedDeletePurgeIdsByClient.get(client) ?? null;
  const bufferedStatuses: EngineWasmSyncStatus[] = [];
  let expectedWorkflowId: number | null = null;
  let resolvePending:
    | ((result: ContainerDeletePurgeWorkflowResult) => void)
    | null = null;

  const match = (
    wf: EngineWasmSyncWorkflowResult,
    expectedId: number | null,
  ): wf is ContainerDeletePurgeWorkflowResult =>
    wf.kind === "containerDeletePurge" &&
    wf.operation === operation &&
    (expectedId === null || wf.requestId === expectedId);

  const unsubscribe = client.onSyncStatus((status) => {
    const candidate = status.lastWorkflowResult;
    if (
      resolvePending &&
      candidate &&
      isFreshWorkflowResult(candidate, expectedWorkflowId, consumedIds) &&
      match(candidate, expectedWorkflowId)
    ) {
      const resolve = resolvePending;
      resolvePending = null;
      resolve(candidate);
      return;
    }
    bufferedStatuses.push(status);
  });

  let dispatched: Awaited<ReturnType<EngineClient["dispatch"]>>;
  try {
    dispatched = await client.dispatch(command);
  } catch (error: unknown) {
    unsubscribe();
    throw error;
  }

  if (
    dispatched.kind !== "containerDeleted" &&
    dispatched.kind !== "containerPurged"
  ) {
    unsubscribe();
    throw new Error(
      `Unexpected response kind '${dispatched.kind}' for '${operation}'.`,
    );
  }
  if (dispatched.result.mode === "local") {
    unsubscribe();
    return { mode: "local", result: dispatched.result };
  }

  expectedWorkflowId = extractStartedWorkflowId(dispatched.result.syncStatus);
  const immediate = findImmediateDeletePurgeResult({
    bufferedStatuses,
    consumedIds,
    expectedWorkflowId,
    match,
    syncStatus: dispatched.result.syncStatus,
  });
  if (immediate) {
    unsubscribe();
    return acceptDeletePurgeWorkflowResult(client, operation, immediate);
  }

  const completed =
    await awaitWorkflowCompletion<ContainerDeletePurgeWorkflowResult>({
      onAbandoned:
        expectedWorkflowId !== null
          ? () => {
              recordConsumedWorkflowRequestId(
                consumedDeletePurgeIdsByClient,
                client,
                expectedWorkflowId,
              );
            }
          : undefined,
      onResolveReady: (resolve) => {
        resolvePending = resolve;
      },
      operationLabel: `containerDeletePurge:${operation}`,
      signal,
      timeoutMs,
      unsubscribe: () => {
        resolvePending = null;
        unsubscribe();
      },
    });
  return acceptDeletePurgeWorkflowResult(client, operation, completed);
}

export function runEngineContainerDeletePurge(
  client: EngineClient,
  command: DeletePurgeCommand,
  operation: ContainerDeletePurgeOperation,
  options?: EngineRemoteWorkflowOptions,
): Promise<DeletePurgeOutcome> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CONTAINER_WORKFLOW_TIMEOUT_MS;
  return enqueueClientWorkflow(
    client,
    async () => {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        if (options?.signal?.aborted) {
          throw new Error(`Remote workflow '${operation}' aborted.`);
        }
        const remainingMs = Math.max(1, deadline - Date.now());
        try {
          return await runSingleDeletePurgeAttempt({
            client,
            command,
            operation,
            signal: options?.signal,
            timeoutMs: remainingMs,
          });
        } catch (error: unknown) {
          if (isEngineSyncHttpBusyError(error) && Date.now() < deadline) {
            await waitForHttpSlotFree(client, options?.signal);
            continue;
          }
          throw error;
        }
      }
    },
    options?.signal,
  );
}

interface RootRefreshTracker {
  sawInProgress: boolean;
}

function isRootListingConfirmedAfter(
  status: EngineWasmSyncStatus,
  baselineGeneration: number,
): boolean {
  return (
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
        (dispatchedStatus.pendingHttpRequestId !== null &&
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

export async function runEngineRefreshRootLane(
  client: EngineClient,
  options?: EngineWasmRefreshRootLaneOptions & EngineRemoteWorkflowOptions,
): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CONTAINER_WORKFLOW_TIMEOUT_MS;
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
      options: {
        ...(options?.confirmRootChildListing !== undefined
          ? { confirmRootChildListing: options.confirmRootChildListing }
          : {}),
        ...(options?.includeActiveRootChildLane !== undefined
          ? { includeActiveRootChildLane: options.includeActiveRootChildLane }
          : {}),
        ...(options?.organizationId !== undefined
          ? { organizationId: options.organizationId }
          : {}),
      },
    })
    .catch(() => null);
  if (dispatched?.kind !== "syncStatus") {
    unsubscribe();
    return false;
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
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      resolvePending = null;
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
    resolvePending = finish;
  });
}
