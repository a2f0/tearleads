import type { EngineClient, EngineWasmSyncStatus } from "@tearleads/client-sdk";
import type { EngineWasmSyncWorkflowResult } from "@tearleads/core/engine-wasm";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";

const BUSY_RETRY_FALLBACK_MS = 25;
const ABANDONED_SECRET_CLEANUP_TTL_MS = 60_000;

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

export function isEngineSyncHttpBusyError(error: unknown): boolean {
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

export function waitForHttpSlotFree(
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

export function extractStartedWorkflowId(
  status: EngineWasmSyncStatus,
): number | null {
  for (const effect of status.effects) {
    if (effect.type === "sendHttp") {
      return effect.requestId;
    }
  }
  return status.pendingHttpRequestId;
}

export type MatchingWorkflowPredicate<
  TResult extends EngineWasmSyncWorkflowResult,
> = (
  result: EngineWasmSyncWorkflowResult,
  expectedWorkflowId: number | null,
) => result is TResult;

export interface ObservedWorkflowResult {
  readonly ref: EngineWasmSyncWorkflowResult;
  readonly requestId: number | null;
  readonly serialized: string;
}

export function observeWorkflowResult(
  result: EngineWasmSyncWorkflowResult,
): ObservedWorkflowResult {
  return {
    ref: result,
    requestId: result.requestId,
    serialized: JSON.stringify(result),
  };
}

export function isFreshWorkflowResult(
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
  // Real transports deserialize every status frame into a fresh object, so
  // compare by value when `requestId` is absent.
  return JSON.stringify(result) !== prior.serialized;
}

export function findMatchingBufferedResult<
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

/**
 * Seeds the per-client `prior` cursor on first use so a `lastWorkflowResult`
 * left behind by a caller outside this helper cannot resolve a fresh workflow
 * whose `requestId` is `null`.
 */
export async function capturePreDispatchWorkflowResult(
  client: EngineClient,
  lastObservedResultByClient: WeakMap<EngineClient, ObservedWorkflowResult>,
): Promise<ObservedWorkflowResult | null> {
  const existing = lastObservedResultByClient.get(client);
  if (existing !== undefined) {
    return existing;
  }
  try {
    const statusRes = await client.dispatch({ method: "syncStatus" });
    if (
      statusRes.kind === "syncStatus" &&
      statusRes.status.lastWorkflowResult !== null
    ) {
      const observed = observeWorkflowResult(
        statusRes.status.lastWorkflowResult,
      );
      lastObservedResultByClient.set(client, observed);
      return observed;
    }
  } catch {
    // Minimal mock transports may not implement `getSyncStatus`.
  }
  return null;
}

/**
 * When a caller aborts or times out a workflow carrying a `claimToken`, drain
 * any stashed sensitive payload (`tokens`, recovery codes, `clientSecret`) from
 * engine scratch storage immediately or when the late response lands so secrets
 * do not linger unclaimed.
 */
export function scheduleAbandonedSecretCleanup(
  client: EngineClient,
  workflowId: number,
  claimToken: string,
): void {
  const drain = () => {
    void client
      .dispatch({
        claimToken,
        method: "takeRemoteWorkflowResult",
        workflowId,
      })
      .catch(() => undefined);
  };
  drain();

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    unsubscribe?.();
  };
  unsubscribe = client.onSyncStatus((status) => {
    const candidate = status.lastWorkflowResult;
    if (candidate && candidate.requestId === workflowId) {
      if (
        candidate.ok &&
        "sensitiveResultAvailable" in candidate &&
        candidate.sensitiveResultAvailable
      ) {
        drain();
      }
      stop();
      return;
    }
    if (status.pendingHttpRequestId !== workflowId) {
      drain();
      stop();
    }
  });
  timer = setTimeout(stop, ABANDONED_SECRET_CLEANUP_TTL_MS);
  if (typeof timer === "object" && "unref" in timer) {
    timer.unref();
  }
}

export function awaitWorkflowCompletion<
  TResult extends EngineWasmSyncWorkflowResult,
>(input: {
  readonly onAbandoned?: (() => void) | undefined;
  readonly onResolveReady: (resolve: (result: TResult) => void) => void;
  readonly operationLabel: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs: number;
  readonly unsubscribe: () => void;
}): Promise<TResult> {
  const {
    onAbandoned,
    onResolveReady,
    operationLabel,
    signal,
    timeoutMs,
    unsubscribe,
  } = input;
  return new Promise<TResult>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      onAbandoned?.();
      reject(new Error(`Remote workflow '${operationLabel}' aborted.`));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      cleanup();
      onAbandoned?.();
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
