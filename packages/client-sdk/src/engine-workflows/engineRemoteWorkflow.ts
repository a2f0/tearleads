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
import type { EngineClient, EngineClientCommand } from "../engine";
import { workflowPolicyOf } from "../engine";
import { createClientQueue, runUnlessAborted } from "./engineClientQueue";
import { interruptWhenSettled } from "./engineForegroundWork";
import { EngineRemoteWorkflowError } from "./engineRemoteWorkflowError";
import {
  type EngineRemoteWorkflowOptions,
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
} from "./engineRemoteWorkflowMatch";
import {
  dispatchWorkflow,
  type WorkflowDispatch,
} from "./engineWorkflowDispatch";

export {
  EngineRemoteWorkflowError,
  type EngineRemoteWorkflowOptions,
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
};

const enqueueExclusiveWorkflow = createClientQueue();

/**
 * Runs `work`, which dispatches `command`, the way the engine lets that workflow
 * run. Exclusive workflows queue for their turn, and nothing else waits here.
 */
export function runWithPolicy<T>(
  client: EngineClient,
  command: EngineClientCommand,
  work: () => Promise<T>,
  signal?: AbortSignal | undefined,
): Promise<T> {
  return workflowPolicyOf(command) === "exclusive"
    ? enqueueExclusiveWorkflow(client, work, signal)
    : runUnlessAborted(work, signal);
}

/**
 * Runs `work` that would cut off requests in flight, like going offline, once every
 * queued workflow and every read in flight has ended.
 */
export function enqueueClientWorkflow<T>(
  client: EngineClient,
  work: () => Promise<T>,
  signal?: AbortSignal | undefined,
): Promise<T> {
  return enqueueExclusiveWorkflow(
    client,
    () => interruptWhenSettled(client, work, signal),
    signal,
  );
}

/**
 * Runs `read` once every exclusive workflow asked for so far has ended. What such a
 * workflow saves before it sends a change is there only while it runs.
 */
export function readAfterExclusiveWorkflows<T>(
  client: EngineClient,
  read: () => Promise<T>,
): Promise<T> {
  return enqueueExclusiveWorkflow(client, read);
}

export async function dispatchAndAwaitWorkflowResult<
  TResult extends EngineWasmSyncWorkflowResult,
>(
  input: Omit<WorkflowDispatch<TResult, never>, "readStart">,
): Promise<TResult> {
  const outcome = await dispatchWorkflow<TResult, never>({
    ...input,
    readStart: (response) =>
      response.kind === "syncStatus"
        ? { kind: "started", status: response.status }
        : null,
  });
  // Only a command with a local mode ends without a result.
  return outcome.kind === "result" ? outcome.result : outcome.value;
}

type EngineRemoteWorkflowResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: EngineWasmRemoteWorkflowKind }
>;

/** The error for a remote workflow that ended without success. */
export function remoteWorkflowFailure(
  result: Extract<EngineRemoteWorkflowResult, { readonly ok: false }>,
  operation: string,
): EngineRemoteWorkflowError {
  return new EngineRemoteWorkflowError(result.error, {
    errorCode: result.errorCode ?? null,
    operation,
    serverMayHaveCommitted: result.serverMayHaveCommitted ?? false,
    status: result.status ?? null,
  });
}

/** Adds the secret part of a result, which the engine hands out only once. */
async function claimSensitiveResult(
  client: EngineClient,
  result: EngineRemoteWorkflowResult,
  claimToken: string | undefined,
): Promise<EngineRemoteWorkflowResult> {
  if (
    !result.ok ||
    !result.sensitiveResultAvailable ||
    result.requestId === null ||
    !claimToken
  ) {
    return result;
  }
  const claimed = await client.dispatch({
    claimToken,
    method: "takeRemoteWorkflowResult",
    workflowId: result.requestId,
  });
  return claimed.kind === "remoteWorkflowResult" && claimed.result.found
    ? { ...result, data: { ...result.data, ...claimed.result.data } }
    : result;
}

export async function runTypedRemoteWorkflow(
  client: EngineClient,
  kind: EngineWasmRemoteWorkflowKind,
  command: EngineClientCommand,
  operation: string,
  claimToken: string | undefined,
  options?: EngineRemoteWorkflowOptions,
): Promise<Readonly<Record<string, unknown>>> {
  return runWithPolicy(
    client,
    command,
    async () => {
      const result =
        await dispatchAndAwaitWorkflowResult<EngineRemoteWorkflowResult>({
          claimToken,
          client,
          collect: (done) => claimSensitiveResult(client, done, claimToken),
          command,
          match: (wf, expectedId): wf is EngineRemoteWorkflowResult =>
            wf.kind === kind &&
            wf.operation === operation &&
            (expectedId === null || wf.requestId === expectedId),
          mayStart: options?.mayStart,
          operationLabel: `${kind}:${operation}`,
          signal: options?.signal,
          timeoutMs: options?.timeoutMs,
        });

      if (!result.ok) {
        throw remoteWorkflowFailure(result, operation);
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

type SyncReadResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: "containerProjectionsQuery" | "documentPullPage" }
>;

function isSuccessOf<TKind extends SyncReadResult["kind"]>(
  result: SyncReadResult,
  kind: TKind,
): result is Extract<
  SyncReadResult,
  { readonly kind: TKind; readonly ok: true }
> {
  return result.ok && result.kind === kind;
}

/** Runs a sync read and returns its result, the only one of its `kind`. */
export function runSyncRead<TKind extends SyncReadResult["kind"]>(
  client: EngineClient,
  kind: TKind,
  command: EngineClientCommand,
  options?: EngineRemoteWorkflowOptions,
) {
  return runWithPolicy(
    client,
    command,
    async () => {
      const result = await dispatchAndAwaitWorkflowResult<SyncReadResult>({
        client,
        command,
        match: (wf, expectedId): wf is SyncReadResult =>
          wf.kind === kind &&
          (expectedId === null || wf.requestId === expectedId),
        mayStart: options?.mayStart,
        operationLabel: command.method,
        signal: options?.signal,
        timeoutMs: options?.timeoutMs,
      });
      if (isSuccessOf(result, kind)) return result;
      throw new EngineRemoteWorkflowError(
        result.ok
          ? `Unexpected result '${result.kind}' for '${command.method}'.`
          : result.error,
        { operation: command.method },
      );
    },
    options?.signal,
  );
}

export async function runEngineSyncPullDocumentPage(
  client: EngineClient,
  frontier: EngineWasmPullDocumentPageInput,
  options?: EngineRemoteWorkflowOptions,
): Promise<EngineWasmDocumentPullResponse> {
  const command = { frontier, method: "syncPullDocumentPage" } as const;
  return (await runSyncRead(client, "documentPullPage", command, options))
    .response;
}
