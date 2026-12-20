import type { EngineWasmSyncWorkflowResult } from "@tearleads/core/engine-wasm";
import { errorMessage as unknownErrorMessage } from "../data/shared/errorMessage";
import type {
  EngineClient,
  EngineWasmSyncStatus,
  EngineWorkflowPolicy,
} from "../engine";

const BUSY_RETRY_FALLBACK_MS = 25;
/** A renewal can back off for a minute, and a status announces its end. */
const RENEWAL_RETRY_FALLBACK_MS = 1_000;
/** What the engine says of work it refused or cut short to renew its session. */
const SESSION_RENEWING = "the session is being renewed";
/** What the engine adds for a read whose read model another request reads. */
const READ_MODEL_BUSY = "for the same read model";
const ABANDONED_SECRET_CLEANUP_TTL_MS = 60_000;
const MAX_TRACKED_CONSUMED_IDS = 128;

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

/**
 * Whether the engine refused a change because the organization had moved on from
 * what it was given, so that the same change can succeed after another read. Not if
 * the server may have made the change.
 */
export function isOutdatedOrganizationError(error: unknown): boolean {
  return (
    error instanceof EngineRemoteWorkflowError &&
    !error.serverMayHaveCommitted &&
    /\bstale\b/iu.test(error.message)
  );
}

/**
 * Whether the engine ended a workflow without its answer because the server
 * refused the session, and nothing it sent can have changed the server. The
 * engine renews the session by itself, so the same workflow can then succeed.
 * Only a remote workflow's result has an error code; a cancelled sync read has
 * the engine's message alone.
 */
export function wasCutShortByRenewal(
  result: EngineWasmSyncWorkflowResult,
): boolean {
  if (result.ok) return false;
  if ("serverMayHaveCommitted" in result && result.serverMayHaveCommitted) {
    return false;
  }
  const errorCode = "errorCode" in result ? result.errorCode : null;
  return (
    errorCode === "session_refresh_required" ||
    result.error === SESSION_RENEWING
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

/** Whether a workflow that found the engine busy could start now. */
function couldStart(
  status: EngineWasmSyncStatus,
  policy: EngineWorkflowPolicy,
): boolean {
  if (status.sessionStanding === "renewing") return false;
  // The engine answers the two questions below for a signed-in device only.
  if (status.authenticated === false) {
    return status.pendingHttpRequestId === null;
  }
  const admitted =
    policy === "exclusive"
      ? status.canStartExclusive
      : status.canStartForegroundConcurrent;
  return admitted ?? status.pendingHttpRequestId === null;
}

function requestsInFlight(status: EngineWasmSyncStatus): ReadonlyArray<number> {
  if (status.activeHttpRequestIds) return status.activeHttpRequestIds;
  return status.pendingHttpRequestId === null
    ? []
    : [status.pendingHttpRequestId];
}

/**
 * Tells of each status in turn whether a request has ended since the one
 * before, or none is in flight at all. The first status has none before it, so
 * it counts only when it shows nothing in flight.
 */
function watchForEndedRequest(): (status: EngineWasmSyncStatus) => boolean {
  let before: ReadonlyArray<number> | null = null;
  return (status) => {
    const now = requestsInFlight(status);
    const ended =
      now.length === 0 ||
      (before?.some((requestId) => !now.includes(requestId)) ?? false);
    before = now;
    return ended;
  };
}

/**
 * Waits until the workflow that `busyError` refused is worth another try. The
 * fallback timer also keeps an exclusive workflow's claim to the next turn, which
 * the engine drops once nobody asks for it.
 *
 * A read whose read model is busy waits for one request to end, while the engine
 * goes on reporting that reads can start. It sits out every status in which no
 * request ended, since trying again then would only be refused again.
 */
export function waitForHttpSlotFree(
  client: EngineClient,
  signal: AbortSignal | undefined,
  busyError?: unknown,
  policy: EngineWorkflowPolicy = "exclusive",
): Promise<void> {
  const refusal = unknownErrorMessage(busyError);
  const fallbackMs = refusal.includes(SESSION_RENEWING)
    ? RENEWAL_RETRY_FALLBACK_MS
    : BUSY_RETRY_FALLBACK_MS;
  const requestEnded = refusal.includes(READ_MODEL_BUSY)
    ? watchForEndedRequest()
    : null;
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
      // Asked of every status, so that each is compared with the one before.
      const worthTrying = requestEnded?.(status) ?? true;
      if (worthTrying && couldStart(status, policy)) finish();
    });
    timer = setTimeout(() => finish(), fallbackMs);
  });
}

/**
 * ID of the workflow a dispatch started, or `null` if it answered at once. Other
 * requests may be in flight, so a dispatch with a result started none of them.
 */
export function extractStartedWorkflowId(
  status: EngineWasmSyncStatus,
): number | null {
  for (const effect of status.effects) {
    if (effect.type === "sendHttp") {
      return effect.requestId;
    }
  }
  return status.lastWorkflowResult ? null : status.pendingHttpRequestId;
}

export type MatchingWorkflowPredicate<
  TResult extends EngineWasmSyncWorkflowResult,
> = (
  result: EngineWasmSyncWorkflowResult,
  expectedWorkflowId: number | null,
) => result is TResult;

export function recordConsumedWorkflowRequestId(
  consumedByClient: WeakMap<EngineClient, Set<number>>,
  client: EngineClient,
  requestId: number | null,
): void {
  if (requestId === null) return;
  let set = consumedByClient.get(client);
  if (!set) {
    set = new Set<number>();
    consumedByClient.set(client, set);
  }
  set.add(requestId);
  if (set.size > MAX_TRACKED_CONSUMED_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

/**
 * Matches a candidate `lastWorkflowResult` against the active dispatch.
 *
 * In Rust `tearleads-engine-wasm`, `lastWorkflowResult` is strictly one-shot
 * (`sync_workflow_codec.rs:156` emits `None` on status polls;
 * `commands_remote.rs:215, 235` emits a synchronous refusal/result only on its
 * own `dispatch` response; async HTTP completions carry an exact numeric
 * `requestId`). Accepting `requestId: null` on a matching dispatch/post-dispatch
 * frame allows repeated identical local refusals (e.g. two `root_access_required`
 * or `invalid_seed_phrase` checks in a row) to settle immediately instead of
 * timing out, while numeric `requestId`s are strictly matched and deduplicated.
 */
export function isFreshWorkflowResult(
  result: EngineWasmSyncWorkflowResult,
  expectedWorkflowId: number | null,
  consumedRequestIds: ReadonlySet<number> | null,
): boolean {
  if (expectedWorkflowId !== null) {
    return result.requestId === expectedWorkflowId;
  }
  if (result.requestId !== null && consumedRequestIds?.has(result.requestId)) {
    return false;
  }
  return true;
}

/** Every result a status carries, including those of workflows it cancelled. */
function workflowResults(
  status: EngineWasmSyncStatus,
): ReadonlyArray<EngineWasmSyncWorkflowResult> {
  const cancelled = status.cancelledWorkflowResults ?? [];
  return status.lastWorkflowResult
    ? [status.lastWorkflowResult, ...cancelled]
    : cancelled;
}

function isWorkflowInFlight(
  status: EngineWasmSyncStatus,
  workflowId: number,
): boolean {
  const workflows = status.activeForegroundWorkflowIds ?? [];
  const requests = status.activeHttpRequestIds ?? [status.pendingHttpRequestId];
  return workflows.includes(workflowId) || requests.includes(workflowId);
}

/**
 * Whether a sign-out dropped the awaited workflow. Its result normally says so;
 * this covers a caller that missed that one status.
 */
export function wasDroppedByLogout(
  status: EngineWasmSyncStatus,
  workflowId: number | null,
): boolean {
  return (
    workflowId !== null &&
    status.lifecycle === "logged_out" &&
    !isWorkflowInFlight(status, workflowId)
  );
}

/**
 * Whether sync logged out, among the statuses that arrived before the engine's
 * reply, after one of them had shown the workflow in flight. An earlier status
 * may predate the workflow, so it proves nothing.
 */
export function wasDroppedWhileStarting(
  statuses: ReadonlyArray<EngineWasmSyncStatus>,
  workflowId: number | null,
): boolean {
  if (workflowId === null) return false;
  const seen = statuses.findIndex((status) =>
    isWorkflowInFlight(status, workflowId),
  );
  return (
    seen >= 0 &&
    statuses.slice(seen + 1).some((s) => wasDroppedByLogout(s, workflowId))
  );
}

function outcomeUnknownError(
  operation: string,
  cause: string,
  errorCode: string,
): EngineRemoteWorkflowError {
  return new EngineRemoteWorkflowError(`${cause} while request was in flight`, {
    errorCode,
    operation,
    serverMayHaveCommitted: true,
  });
}

export const workflowDroppedError = (operation: string) =>
  outcomeUnknownError(
    operation,
    "sync logged out",
    "logout_cancelled_outcome_unknown",
  );

/** The engine that ran the workflow is gone, and its answer with it. */
export const workflowLostError = (operation: string) =>
  outcomeUnknownError(
    operation,
    "the engine was replaced",
    "engine_replaced_outcome_unknown",
  );

/** Finds the result of the awaited workflow in `status`, if it carries one. */
export function findMatchingResult<
  TResult extends EngineWasmSyncWorkflowResult,
>(
  status: EngineWasmSyncStatus,
  expectedWorkflowId: number | null,
  consumedRequestIds: ReadonlySet<number> | null,
  match: MatchingWorkflowPredicate<TResult>,
): TResult | null {
  for (const result of workflowResults(status)) {
    if (
      isFreshWorkflowResult(result, expectedWorkflowId, consumedRequestIds) &&
      match(result, expectedWorkflowId)
    ) {
      return result;
    }
  }
  return null;
}

export function findMatchingBufferedResult<
  TResult extends EngineWasmSyncWorkflowResult,
>(
  bufferedStatuses: ReadonlyArray<EngineWasmSyncStatus>,
  expectedWorkflowId: number | null,
  consumedRequestIds: ReadonlySet<number> | null,
  match: MatchingWorkflowPredicate<TResult>,
): TResult | null {
  for (const buffered of bufferedStatuses) {
    const result = findMatchingResult(
      buffered,
      expectedWorkflowId,
      consumedRequestIds,
      match,
    );
    if (result) return result;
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
    const candidate = workflowResults(status).find(
      (result) => result.requestId === workflowId,
    );
    if (candidate) {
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
    if (!isWorkflowInFlight(status, workflowId)) {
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
  readonly onReady: (settle: {
    readonly reject: (error: Error) => void;
    readonly resolve: (result: TResult) => void;
  }) => void;
  /** Called at once when the wait ends, however it ends. */
  readonly onSettled: () => void;
  readonly operationLabel: string;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs: number;
}): Promise<TResult> {
  const { onAbandoned, onReady, onSettled, operationLabel, signal, timeoutMs } =
    input;
  return new Promise<TResult>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      onSettled();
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
    onReady({
      reject: (error) => {
        cleanup();
        reject(error);
      },
      resolve: (result) => {
        cleanup();
        resolve(result);
      },
    });
  });
}
