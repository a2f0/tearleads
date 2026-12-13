import type {
  EngineClient,
  EngineClientCommand,
  EngineWasmSyncStatus,
} from "@tearleads/client-sdk";
import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteOrgWorkflowInput,
  EngineRemoteRootAdminInput,
  EngineWasmDocumentPullResponse,
  EngineWasmPullDocumentPageInput,
  EngineWasmRemoteWorkflowKind,
  EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";

const DEFAULT_WORKFLOW_TIMEOUT_MS = 30_000;
const BUSY_RETRY_FALLBACK_MS = 25;
const MAX_BUSY_RETRIES = 40;

const clientWorkflowQueues = new WeakMap<EngineClient, Promise<void>>();

export interface EngineRemoteWorkflowOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export class EngineRemoteWorkflowError extends Error {
  readonly errorCode: string | null;
  readonly operation: string;
  readonly serverMayHaveCommitted: boolean;
  readonly status: number | null;

  constructor(
    message: string,
    details: {
      readonly errorCode?: string | null | undefined;
      readonly operation: string;
      readonly serverMayHaveCommitted?: boolean | undefined;
      readonly status?: number | null | undefined;
    },
  ) {
    super(message);
    this.name = "EngineRemoteWorkflowError";
    this.errorCode = details.errorCode ?? null;
    this.operation = details.operation;
    this.serverMayHaveCommitted = details.serverMayHaveCommitted ?? false;
    this.status = details.status ?? null;
  }
}

function isEngineSyncHttpBusyError(error: unknown): boolean {
  const message = unknownErrorMessage(error);
  return (
    message.includes("sync_http_busy") ||
    message.includes("another sync HTTP operation is already in flight")
  );
}

export function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readRecordField(
  record: Readonly<Record<string, unknown>>,
  key: string,
): unknown {
  return record[key];
}

export function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function generateEngineClaimToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let token = "";
  for (const byte of bytes) {
    token += byte.toString(16).padStart(2, "0");
  }
  return token;
}

function enqueueClientWorkflow<T>(
  client: EngineClient,
  work: () => Promise<T>,
): Promise<T> {
  const previous = clientWorkflowQueues.get(client) ?? Promise.resolve();
  const next = previous.then(work, work);
  clientWorkflowQueues.set(
    client,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

function waitForHttpSlotFree(
  client: EngineClient,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Remote engine workflow aborted."));
      return;
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      unsubscribe?.();
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish(new Error("Remote engine workflow aborted."));
    signal?.addEventListener("abort", onAbort, { once: true });
    unsubscribe = client.onSyncStatus((status) => {
      if (status.pendingHttpRequestId === null) {
        finish();
      }
    });
    timer = setTimeout(() => finish(), BUSY_RETRY_FALLBACK_MS);
  });
}

function extractStartedWorkflowId(status: EngineWasmSyncStatus): number | null {
  for (const effect of status.effects) {
    if (effect.type === "sendHttp") {
      return effect.requestId;
    }
  }
  return status.pendingHttpRequestId;
}

type MatchingWorkflowPredicate<TResult extends EngineWasmSyncWorkflowResult> = (
  result: EngineWasmSyncWorkflowResult,
  expectedWorkflowId: number | null,
) => result is TResult;

interface ObservedWorkflowResult {
  readonly ref: EngineWasmSyncWorkflowResult;
  readonly requestId: number | null;
}

const lastObservedResultByClient = new WeakMap<
  EngineClient,
  ObservedWorkflowResult
>();

function isFreshWorkflowResult(
  result: EngineWasmSyncWorkflowResult,
  expectedWorkflowId: number | null,
  prior: ObservedWorkflowResult | null,
): boolean {
  if (expectedWorkflowId !== null) {
    return result.requestId === expectedWorkflowId;
  }
  if (!prior) return true;
  if (result === prior.ref) return false;
  if (result.requestId !== null && prior.requestId !== null) {
    return result.requestId !== prior.requestId;
  }
  return true;
}

function findMatchingBufferedResult<
  TResult extends EngineWasmSyncWorkflowResult,
>(
  bufferedStatuses: ReadonlyArray<EngineWasmSyncStatus>,
  expectedWorkflowId: number | null,
  prior: ObservedWorkflowResult | null,
  match: MatchingWorkflowPredicate<TResult>,
): TResult | null {
  for (const buffered of bufferedStatuses) {
    const candidate = buffered.lastWorkflowResult;
    if (
      candidate &&
      isFreshWorkflowResult(candidate, expectedWorkflowId, prior) &&
      match(candidate, expectedWorkflowId)
    ) {
      return candidate;
    }
  }
  return null;
}

function awaitWorkflowCompletion<
  TResult extends EngineWasmSyncWorkflowResult,
>(input: {
  readonly onResolveReady: (resolve: (result: TResult) => void) => void;
  readonly operationLabel: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs: number;
  readonly unsubscribe: () => void;
}): Promise<TResult> {
  const { onResolveReady, operationLabel, signal, timeoutMs, unsubscribe } =
    input;
  return new Promise<TResult>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error(`Remote workflow '${operationLabel}' aborted.`));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Remote workflow '${operationLabel}' timed out after ${timeoutMs}ms.`,
        ),
      );
    }, timeoutMs);
    onResolveReady((result) => {
      cleanup();
      resolve(result);
    });
  });
}

async function runSingleWorkflowAttempt<
  TResult extends EngineWasmSyncWorkflowResult,
>(input: {
  readonly client: EngineClient;
  readonly command: EngineClientCommand;
  readonly match: MatchingWorkflowPredicate<TResult>;
  readonly operationLabel: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs: number;
}): Promise<TResult> {
  const { client, command, match, operationLabel, signal, timeoutMs } = input;
  const prior = lastObservedResultByClient.get(client) ?? null;
  const bufferedStatuses: EngineWasmSyncStatus[] = [];
  let expectedWorkflowId: number | null = null;
  let resolvePending: ((result: TResult) => void) | null = null;
  const recordAccepted = (result: TResult): TResult => {
    lastObservedResultByClient.set(client, {
      ref: result,
      requestId: result.requestId,
    });
    return result;
  };

  const unsubscribe = client.onSyncStatus((status) => {
    const candidate = status.lastWorkflowResult;
    if (
      resolvePending &&
      candidate &&
      isFreshWorkflowResult(candidate, expectedWorkflowId, prior) &&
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

  const { status } = dispatched;
  expectedWorkflowId = extractStartedWorkflowId(status);
  // Only accept an immediate `lastWorkflowResult` when no HTTP work is pending
  // and the result is demonstrably newer than the prior workflow on this client
  // (preventing sticky pre-dispatch results from resolving the new call).
  if (
    expectedWorkflowId === null &&
    status.pendingHttpRequestId === null &&
    status.lastWorkflowResult &&
    isFreshWorkflowResult(status.lastWorkflowResult, null, prior) &&
    match(status.lastWorkflowResult, null)
  ) {
    unsubscribe();
    return recordAccepted(status.lastWorkflowResult);
  }

  const bufferedMatch = findMatchingBufferedResult(
    bufferedStatuses,
    expectedWorkflowId,
    prior,
    match,
  );
  if (bufferedMatch) {
    unsubscribe();
    return recordAccepted(bufferedMatch);
  }

  return awaitWorkflowCompletion({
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

async function dispatchAndAwaitWorkflowResult<
  TResult extends EngineWasmSyncWorkflowResult,
>(input: {
  readonly client: EngineClient;
  readonly command: EngineClientCommand;
  readonly match: MatchingWorkflowPredicate<TResult>;
  readonly operationLabel: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}): Promise<TResult> {
  const { client, operationLabel, signal } = input;
  const timeoutMs = input.timeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS;

  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt += 1) {
    if (signal?.aborted) {
      throw new Error(`Remote workflow '${operationLabel}' aborted.`);
    }
    try {
      return await runSingleWorkflowAttempt({ ...input, timeoutMs });
    } catch (error: unknown) {
      if (isEngineSyncHttpBusyError(error) && attempt < MAX_BUSY_RETRIES) {
        await waitForHttpSlotFree(client, signal);
        continue;
      }
      throw error;
    }
  }

  throw new Error(
    `Remote workflow '${operationLabel}' exceeded busy retry limit.`,
  );
}

type EngineRemoteWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: EngineWasmRemoteWorkflowKind }
>;

async function runTypedRemoteWorkflow(
  client: EngineClient,
  kind: EngineWasmRemoteWorkflowKind,
  command: EngineClientCommand,
  operation: string,
  claimToken: string | undefined,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return enqueueClientWorkflow(client, async () => {
    const result =
      await dispatchAndAwaitWorkflowResult<EngineRemoteWorkflowResult>({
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
  });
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

type DocumentPullPageWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: "documentPullPage" }
>;

export function runEngineSyncPullDocumentPage(
  client: EngineClient,
  frontier: EngineWasmPullDocumentPageInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<EngineWasmDocumentPullResponse> {
  return enqueueClientWorkflow(client, async () => {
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
  });
}
