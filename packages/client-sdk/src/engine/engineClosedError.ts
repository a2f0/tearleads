/**
 * The client was closed, or its database is being deleted. Somebody asked for
 * that, so work that was still under way ends with it and has not failed.
 */
export class EngineClosedError extends Error {
  override readonly name = "EngineClosedError";
}

export function isEngineClosedError(
  error: unknown,
): error is EngineClosedError {
  return error instanceof EngineClosedError;
}
