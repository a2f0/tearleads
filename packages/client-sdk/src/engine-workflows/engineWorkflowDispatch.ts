import type { EngineWasmSyncWorkflowResult } from "@tearleads/core/engine-wasm";
import type {
  EngineClient,
  EngineClientCommand,
  EngineWasmSyncStatus,
  EngineWorkflowPolicy,
} from "../engine";
import { workflowPolicyOf } from "../engine";
import { trackForegroundWork } from "./engineForegroundWork";
import {
  isEngineSyncHttpBusyError,
  WorkflowNotStartedError,
  workflowDroppedError,
  workflowLostError,
} from "./engineRemoteWorkflowError";
import {
  awaitWorkflowCompletion,
  extractStartedWorkflowId,
  findMatchingBufferedResult,
  findMatchingResult,
  type MatchingWorkflowPredicate,
  recordConsumedWorkflowRequestId,
  scheduleAbandonedSecretCleanup,
  waitForHttpSlotFree,
  wasCutShortByRenewal,
  wasDroppedByLogout,
  wasDroppedWhileStarting,
} from "./engineRemoteWorkflowMatch";
import { readSettledStatus } from "./engineSettledRenewal";

const DEFAULT_WORKFLOW_TIMEOUT_MS = 30_000;

const consumedRequestIdsByClient = new WeakMap<EngineClient, Set<number>>();

type EngineResponse = Awaited<ReturnType<EngineClient["dispatch"]>>;

/** What the engine's reply to a workflow command says about the workflow. */
export type WorkflowStart<TLocal> =
  | { readonly kind: "local"; readonly value: TLocal }
  | { readonly kind: "started"; readonly status: EngineWasmSyncStatus };

export type WorkflowOutcome<TResult, TLocal> =
  | { readonly kind: "local"; readonly value: TLocal }
  | { readonly kind: "result"; readonly result: TResult };

export interface WorkflowDispatch<
  TResult extends EngineWasmSyncWorkflowResult,
  TLocal,
> {
  readonly claimToken?: string | undefined;
  /**
   * Collects what the engine still holds for a result, such as a session token.
   * The workflow counts as in flight until this ends, because replacing the
   * engine's sync runtime would discard it.
   */
  readonly collect?: ((result: TResult) => Promise<TResult>) | undefined;
  readonly client: EngineClient;
  readonly command: EngineClientCommand;
  readonly match: MatchingWorkflowPredicate<TResult>;
  readonly operationLabel: string;
  /** Reads the engine's reply, or returns `null` if it is not one to expect. */
  readonly readStart: (
    response: EngineResponse,
  ) => WorkflowStart<TLocal> | null;
  readonly signal?: AbortSignal | undefined;
  /** See {@link EngineRemoteWorkflowOptions.mayStart}. */
  readonly mayStart?: (() => boolean) | undefined;
  /** See {@link EngineRemoteWorkflowOptions.onStarted}. */
  readonly onStarted?: (() => void) | undefined;
  readonly timeoutMs?: number | undefined;
}

/** The ids this client's callers already took, shared by attempts that overlap. */
function consumedRequestIdsOf(client: EngineClient): Set<number> {
  let consumed = consumedRequestIdsByClient.get(client);
  if (!consumed) {
    const ids = new Set<number>();
    consumed = ids;
    consumedRequestIdsByClient.set(client, ids);
    // A new engine numbers its requests from 1 again.
    client.onEngineRestart?.(() => ids.clear());
  }
  return consumed;
}

function abandonWorkflow(
  client: EngineClient,
  workflowId: number,
  claimToken: string | undefined,
): void {
  recordConsumedWorkflowRequestId(
    consumedRequestIdsByClient,
    client,
    workflowId,
  );
  if (claimToken) {
    scheduleAbandonedSecretCleanup(client, workflowId, claimToken);
  }
}

async function runWorkflowAttempt<
  TResult extends EngineWasmSyncWorkflowResult,
  TLocal,
>(
  input: WorkflowDispatch<TResult, TLocal>,
  timeoutMs: number,
): Promise<WorkflowOutcome<TResult, TLocal>> {
  const { claimToken, client, command, match, operationLabel, signal } = input;
  // Asked again for each attempt, since the workflow may have waited for its turn.
  if (input.mayStart?.() === false) {
    throw new WorkflowNotStartedError(operationLabel);
  }
  const consumed = consumedRequestIdsOf(client);
  const bufferedStatuses: EngineWasmSyncStatus[] = [];
  let workflowId: number | null = null;
  let waiting: {
    readonly reject: (error: Error) => void;
    readonly resolve: (result: TResult) => void;
  } | null = null;
  // Marks the result as taken at once, so that no other caller takes it from
  // the same status.
  const take = (result: TResult): TResult => {
    recordConsumedWorkflowRequestId(
      consumedRequestIdsByClient,
      client,
      result.requestId,
    );
    return result;
  };
  const finish = async (
    result: TResult,
  ): Promise<WorkflowOutcome<TResult, TLocal>> => ({
    kind: "result",
    result: input.collect ? await input.collect(result) : result,
  });

  const unsubscribe = client.onSyncStatus((status) => {
    if (!waiting) {
      bufferedStatuses.push(status);
      return;
    }
    const result = findMatchingResult(status, workflowId, consumed, match);
    if (result) {
      waiting.resolve(take(result));
    } else if (wasDroppedByLogout(status, workflowId)) {
      waiting.reject(workflowDroppedError(operationLabel));
    }
  });
  // A new engine gives the same number to another request, whose result must
  // not pass for this one's. Before the wait there is nothing to refuse: the
  // command either fails with its engine, or was still queued and goes to the
  // new one. Its answer is taken before another engine can be announced.
  const unsubscribeRestart = client.onEngineRestart?.(() => {
    bufferedStatuses.length = 0;
    waiting?.reject(workflowLostError(operationLabel));
  });
  // Runs at once when the wait ends, so that a caller which gave up takes no
  // result that arrives right after.
  let listening = true;
  const stopListening = () => {
    waiting = null;
    if (listening) {
      unsubscribe();
      unsubscribeRestart?.();
    }
    listening = false;
  };

  try {
    const response = await client.dispatch(command);
    const start = input.readStart(response);
    if (!start) {
      throw new Error(
        `Unexpected response kind '${response.kind}' for '${operationLabel}'.`,
      );
    }
    if (start.kind === "local") return start;
    const startedId = extractStartedWorkflowId(start.status);
    workflowId = startedId;
    const early =
      (startedId === null
        ? findMatchingResult(start.status, null, consumed, match)
        : null) ??
      findMatchingBufferedResult(bufferedStatuses, startedId, consumed, match);
    if (!early || early.ok) {
      input.onStarted?.();
    }
    if (early) return await finish(take(early));
    if (wasDroppedWhileStarting(bufferedStatuses, startedId)) {
      throw workflowDroppedError(operationLabel);
    }
    const completed = await awaitWorkflowCompletion<TResult>({
      onAbandoned:
        startedId === null
          ? undefined
          : () => abandonWorkflow(client, startedId, claimToken),
      onReady: (settle) => {
        waiting = settle;
      },
      onSettled: stopListening,
      operationLabel,
      signal,
      timeoutMs,
    });
    return await finish(completed);
  } finally {
    stopListening();
  }
}

/**
 * Waits for the renewal to end, and tells whether a read it cut short is worth
 * another attempt: only before `deadline`, and only if the renewal left a
 * session the engine can use. A session that needs the host to sign in would
 * refuse the read again.
 */
async function renewalLeftUsableSession(
  client: EngineClient,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    const settled = await readSettledStatus(
      client,
      Math.max(0, deadline - Date.now()),
      signal,
    );
    return (
      settled !== "renewing" &&
      settled !== null &&
      settled.authenticated &&
      settled.sessionStanding === "usable" &&
      Date.now() < deadline
    );
  } catch {
    // An engine that is closed or not syncing has no session to try with.
    return false;
  }
}

/**
 * Whether to attempt `outcome`'s workflow again: only a read that the engine
 * cut short to renew its session, once the renewal has left a usable session.
 * A workflow that runs alone is never repeated, since only its caller can
 * decide that. Any other outcome is returned at once, whatever the caller has
 * done since.
 */
async function runsAgainAfterRenewal<
  TResult extends EngineWasmSyncWorkflowResult,
  TLocal,
>(
  client: EngineClient,
  policy: EngineWorkflowPolicy,
  outcome: WorkflowOutcome<TResult, TLocal>,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (
    policy !== "concurrent" ||
    outcome.kind !== "result" ||
    !wasCutShortByRenewal(outcome.result)
  ) {
    return false;
  }
  const usable = await renewalLeftUsableSession(client, deadline, signal);
  // A caller that gave up during the wait hears so when the next attempt begins.
  return usable || signal?.aborted === true;
}

/**
 * Dispatches a workflow, trying again while the engine is too busy for it, and
 * waits for its result. A read that the engine cut short to renew its session
 * runs once more after the renewal, as a read that had not yet started would.
 */
export async function dispatchWorkflow<
  TResult extends EngineWasmSyncWorkflowResult,
  TLocal,
>(
  input: WorkflowDispatch<TResult, TLocal>,
): Promise<WorkflowOutcome<TResult, TLocal>> {
  const { client, command, operationLabel, signal } = input;
  const policy = workflowPolicyOf(command);
  const deadline =
    Date.now() + (input.timeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS);
  let retriedAfterRenewal = false;
  while (true) {
    if (signal?.aborted) {
      throw new Error(`Remote workflow '${operationLabel}' aborted.`);
    }
    let outcome: WorkflowOutcome<TResult, TLocal>;
    try {
      outcome = await trackForegroundWork(
        client,
        () => runWorkflowAttempt(input, Math.max(1, deadline - Date.now())),
        signal,
        policy === "preempt",
      );
    } catch (error: unknown) {
      if (!isEngineSyncHttpBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
      await waitForHttpSlotFree(client, signal, error, policy);
      continue;
    }
    const again =
      !retriedAfterRenewal &&
      (await runsAgainAfterRenewal(client, policy, outcome, deadline, signal));
    if (!again) return outcome;
    retriedAfterRenewal = true;
  }
}
