import { errorMessage as unknownErrorMessage } from "../data/shared/errorMessage";
import { EngineLostError } from "../sqlite/engine-worker/engineLostError";
import { WorkflowTimeoutError } from "./engineWorkflowTimeout";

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

/** Its caller stopped a workflow that was still waiting to start. */
export class WorkflowNotStartedError extends Error {
  override readonly name = "WorkflowNotStartedError";
}

export function isEngineSyncHttpBusyError(error: unknown): boolean {
  const message = unknownErrorMessage(error);
  return (
    message.includes("sync_http_busy") ||
    message.includes("another sync HTTP operation is already in flight")
  );
}

/**
 * Whether a failed remote workflow may already have committed on the server:
 * the engine flagged `serverMayHaveCommitted`, the client stopped waiting while
 * the engine kept running (`WorkflowTimeoutError`), or the engine worker or tab
 * was lost mid-flight (`EngineLostError`).
 */
export function isRemoteWorkflowOutcomeAmbiguous(error: unknown): boolean {
  return (
    (error instanceof EngineRemoteWorkflowError &&
      error.serverMayHaveCommitted) ||
    error instanceof WorkflowTimeoutError ||
    error instanceof EngineLostError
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
