import type {
  EngineRemoteBillingWorkflowInput,
  EngineRemoteRootBillingAdminInput,
} from "@tearleads/core/engine-billing";
import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteOrgWorkflowInput,
  EngineRemoteRootAdminInput,
  EngineWasmDocumentPullResponse,
  EngineWasmPullDocumentPageInput,
  EngineWasmRemoteWorkflowKind,
  EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import type {
  EngineClient,
  EngineClientCommand,
  EngineWasmSyncStatus,
} from "../engine";
import {
  awaitWorkflowCompletion,
  EngineRemoteWorkflowError,
  type EngineRemoteWorkflowOptions,
  extractStartedWorkflowId,
  findMatchingBufferedResult,
  generateEngineClaimToken,
  isEngineSyncHttpBusyError,
  isFreshWorkflowResult,
  isPlainRecord,
  type MatchingWorkflowPredicate,
  readNonEmptyString,
  readRecordField,
  recordConsumedWorkflowRequestId,
  scheduleAbandonedSecretCleanup,
  waitForHttpSlotFree,
} from "./engineRemoteWorkflowMatch";

export {
  EngineRemoteWorkflowError,
  type EngineRemoteWorkflowOptions,
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
};

const DEFAULT_WORKFLOW_TIMEOUT_MS = 30_000;

const clientWorkflowQueues = new WeakMap<EngineClient, Promise<void>>();
const consumedRequestIdsByClient = new WeakMap<EngineClient, Set<number>>();

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Attach a handler so an already-started rejected promise never surfaces
    // as an unhandled rejection after we return the abort error immediately.
    void promise.catch(() => undefined);
    return Promise.reject(new Error("Remote engine workflow aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Remote engine workflow aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function enqueueClientWorkflow<T>(
  client: EngineClient,
  work: () => Promise<T>,
  signal?: AbortSignal | undefined,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new Error("Remote engine workflow aborted."));
  }
  const previous = clientWorkflowQueues.get(client) ?? Promise.resolve();
  const guardedWork = () => {
    if (signal?.aborted) {
      return Promise.reject(new Error("Remote engine workflow aborted."));
    }
    return work();
  };
  const next = previous.then(guardedWork, guardedWork);
  clientWorkflowQueues.set(
    client,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  // If `signal` aborts while queued behind a slow head-of-line request, reject
  // the caller promptly instead of blocking until the earlier request settles.
  return raceWithAbort(next, signal);
}

function resolveImmediateOrBufferedResult<
  TResult extends EngineWasmSyncWorkflowResult,
>(input: {
  readonly bufferedStatuses: ReadonlyArray<EngineWasmSyncStatus>;
  readonly consumedRequestIds: ReadonlySet<number> | null;
  readonly expectedWorkflowId: number | null;
  readonly match: MatchingWorkflowPredicate<TResult>;
  readonly status: EngineWasmSyncStatus;
}): TResult | null {
  const {
    bufferedStatuses,
    consumedRequestIds,
    expectedWorkflowId,
    match,
    status,
  } = input;
  if (
    expectedWorkflowId === null &&
    status.pendingHttpRequestId === null &&
    status.lastWorkflowResult &&
    isFreshWorkflowResult(
      status.lastWorkflowResult,
      null,
      consumedRequestIds,
    ) &&
    match(status.lastWorkflowResult, null)
  ) {
    return status.lastWorkflowResult;
  }
  return findMatchingBufferedResult(
    bufferedStatuses,
    expectedWorkflowId,
    consumedRequestIds,
    match,
  );
}

function createWorkflowAbandonHandler(
  client: EngineClient,
  expectedWorkflowId: number | null,
  claimToken: string | undefined,
): (() => void) | undefined {
  if (expectedWorkflowId === null) return undefined;
  return () => {
    recordConsumedWorkflowRequestId(
      consumedRequestIdsByClient,
      client,
      expectedWorkflowId,
    );
    if (claimToken) {
      scheduleAbandonedSecretCleanup(client, expectedWorkflowId, claimToken);
    }
  };
}

async function runSingleWorkflowAttempt<
  TResult extends EngineWasmSyncWorkflowResult,
>(input: {
  readonly claimToken?: string | undefined;
  readonly client: EngineClient;
  readonly command: EngineClientCommand;
  readonly match: MatchingWorkflowPredicate<TResult>;
  readonly operationLabel: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs: number;
}): Promise<TResult> {
  const {
    claimToken,
    client,
    command,
    match,
    operationLabel,
    signal,
    timeoutMs,
  } = input;
  const consumedRequestIds = consumedRequestIdsByClient.get(client) ?? null;
  const bufferedStatuses: EngineWasmSyncStatus[] = [];
  let expectedWorkflowId: number | null = null;
  let resolvePending: ((result: TResult) => void) | null = null;
  const recordAccepted = (result: TResult): TResult => {
    recordConsumedWorkflowRequestId(
      consumedRequestIdsByClient,
      client,
      result.requestId,
    );
    return result;
  };

  const unsubscribe = client.onSyncStatus((status) => {
    const candidate = status.lastWorkflowResult;
    if (
      resolvePending &&
      candidate &&
      isFreshWorkflowResult(
        candidate,
        expectedWorkflowId,
        consumedRequestIds,
      ) &&
      match(candidate, expectedWorkflowId)
    ) {
      const resolve = resolvePending;
      resolvePending = null;
      resolve(recordAccepted(candidate));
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

  if (dispatched.kind !== "syncStatus") {
    unsubscribe();
    throw new Error(
      `Unexpected response kind '${dispatched.kind}' for '${operationLabel}'.`,
    );
  }

  expectedWorkflowId = extractStartedWorkflowId(dispatched.status);
  const immediate = resolveImmediateOrBufferedResult({
    bufferedStatuses,
    consumedRequestIds,
    expectedWorkflowId,
    match,
    status: dispatched.status,
  });
  if (immediate) {
    unsubscribe();
    return recordAccepted(immediate);
  }

  return awaitWorkflowCompletion({
    onAbandoned: createWorkflowAbandonHandler(
      client,
      expectedWorkflowId,
      claimToken,
    ),
    onResolveReady: (resolve) => {
      resolvePending = resolve;
    },
    operationLabel,
    signal,
    timeoutMs,
    unsubscribe: () => {
      resolvePending = null;
      unsubscribe();
    },
  });
}

export async function dispatchAndAwaitWorkflowResult<
  TResult extends EngineWasmSyncWorkflowResult,
>(input: {
  readonly claimToken?: string | undefined;
  readonly client: EngineClient;
  readonly command: EngineClientCommand;
  readonly match: MatchingWorkflowPredicate<TResult>;
  readonly operationLabel: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}): Promise<TResult> {
  const { client, operationLabel, signal } = input;
  const timeoutMs = input.timeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (signal?.aborted) {
      throw new Error(`Remote workflow '${operationLabel}' aborted.`);
    }
    const remainingMs = Math.max(1, deadline - Date.now());
    try {
      return await runSingleWorkflowAttempt({
        ...input,
        timeoutMs: remainingMs,
      });
    } catch (error: unknown) {
      if (isEngineSyncHttpBusyError(error) && Date.now() < deadline) {
        await waitForHttpSlotFree(client, signal, error);
        continue;
      }
      throw error;
    }
  }
}

type EngineRemoteWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: EngineWasmRemoteWorkflowKind }
>;

export async function runTypedRemoteWorkflow(
  client: EngineClient,
  kind: EngineWasmRemoteWorkflowKind,
  command: EngineClientCommand,
  operation: string,
  claimToken: string | undefined,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return enqueueClientWorkflow(
    client,
    async () => {
      const result =
        await dispatchAndAwaitWorkflowResult<EngineRemoteWorkflowResult>({
          claimToken,
          client,
          command,
          match: (wf, expectedId): wf is EngineRemoteWorkflowResult =>
            wf.kind === kind &&
            wf.operation === operation &&
            (expectedId === null || wf.requestId === expectedId),
          operationLabel: `${kind}:${operation}`,
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
        });

      if (!result.ok) {
        throw new EngineRemoteWorkflowError(result.error, {
          errorCode: result.errorCode ?? null,
          operation,
          serverMayHaveCommitted: result.serverMayHaveCommitted ?? false,
          status: result.status ?? null,
        });
      }

      if (
        result.sensitiveResultAvailable &&
        result.requestId !== null &&
        claimToken
      ) {
        const claimed = await client.dispatch({
          claimToken,
          method: "takeRemoteWorkflowResult",
          workflowId: result.requestId,
        });
        if (claimed.kind === "remoteWorkflowResult" && claimed.result.found) {
          return { ...result.data, ...claimed.result.data };
        }
      }

      return result.data;
    },
    options?.signal,
  );
}

export function runEngineRemoteAuthWorkflow(
  client: EngineClient,
  input: EngineRemoteAuthWorkflowInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return runTypedRemoteWorkflow(
    client,
    "remoteAuthWorkflow",
    { input, method: "remoteAuthWorkflow" },
    input.operation,
    input.claimToken,
    options,
  );
}

export function runEngineRemoteOrgWorkflow(
  client: EngineClient,
  input: EngineRemoteOrgWorkflowInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return runTypedRemoteWorkflow(
    client,
    "remoteOrgWorkflow",
    { input, method: "remoteOrgWorkflow" },
    input.operation,
    input.claimToken,
    options,
  );
}

export function runEngineRemoteRootAdmin(
  client: EngineClient,
  input: EngineRemoteRootAdminInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return runTypedRemoteWorkflow(
    client,
    "remoteRootAdmin",
    { input, method: "remoteRootAdmin" },
    input.operation,
    input.claimToken,
    options,
  );
}

export function runEngineRemoteBillingWorkflow(
  client: EngineClient,
  input: EngineRemoteBillingWorkflowInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return runTypedRemoteWorkflow(
    client,
    "remoteOrgWorkflow",
    { input, method: "remoteBillingWorkflow" },
    "billing",
    input.claimToken,
    options,
  );
}

export function runEngineRemoteRootBillingAdmin(
  client: EngineClient,
  input: EngineRemoteRootBillingAdminInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return runTypedRemoteWorkflow(
    client,
    "remoteRootAdmin",
    { input, method: "remoteRootBillingAdmin" },
    input.operation,
    input.claimToken,
    options,
  );
}

type DocumentPullPageWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: "documentPullPage" }
>;

export function runEngineSyncPullDocumentPage(
  client: EngineClient,
  frontier: EngineWasmPullDocumentPageInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<EngineWasmDocumentPullResponse> {
  return enqueueClientWorkflow(
    client,
    async () => {
      const result =
        await dispatchAndAwaitWorkflowResult<DocumentPullPageWorkflowResult>({
          client,
          command: { frontier, method: "syncPullDocumentPage" },
          match: (wf, expectedId): wf is DocumentPullPageWorkflowResult =>
            wf.kind === "documentPullPage" &&
            (expectedId === null || wf.requestId === expectedId),
          operationLabel: "syncPullDocumentPage",
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
        });
      if (!result.ok) {
        throw new EngineRemoteWorkflowError(result.error, {
          operation: "syncPullDocumentPage",
        });
      }
      return result.response;
    },
    options?.signal,
  );
}
