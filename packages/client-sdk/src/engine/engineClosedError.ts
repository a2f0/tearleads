/**
 * The client was closed, or its database is being deleted, before the command
 * was sent. Somebody asked for that, and the command was certainly not carried
 * out. One that was already sent keeps the error of its transport instead, since
 * it may have been carried out.
 */
export class EngineClosedError extends Error {
  override readonly name = "EngineClosedError";
}

export function isEngineClosedError(
  error: unknown,
): error is EngineClosedError {
  return error instanceof EngineClosedError;
}
