import type { EngineWorkerLeaderState } from "./engineWorkerLeaderMachine";

/**
 * The engine that a command went to is gone, or did not answer in time. Whether
 * it carried the command out is unknown: only the database can tell.
 */
export class EngineLostError extends Error {
  override readonly name = "EngineLostError";
}

export function isEngineLostError(error: unknown): error is EngineLostError {
  return error instanceof EngineLostError;
}

/**
 * What a command is told that got no engine in `state`. Without another attempt
 * no engine will come, so nobody must wait for one.
 */
export function noEngineError(
  state: EngineWorkerLeaderState,
  message: string,
): Error {
  return state.status === "failed" && state.retryAttempt > 0
    ? new EngineLostError(message)
    : new Error(message);
}

/** What a coordinator without an engine answers, for now or for good. */
export function coordinatorFailed(
  state: Extract<EngineWorkerLeaderState, { readonly status: "failed" }>,
): Error {
  return noEngineError(
    state,
    `Co-located Rust engine coordinator failed: ${state.reason}`,
  );
}
