/**
 * The client was closed, or its database is being deleted, before the command
 * was sent. Somebody asked for that, and the command was certainly not carried
 * out. One that was already sent keeps the error of its transport instead, since
 * it may have been carried out. Only the read of a slice can also end with this
 * after it was sent, because its answer came too late to be shown.
 */
export class EngineClosedError extends Error {
  override readonly name = "EngineClosedError";
}

export function isEngineClosedError(
  error: unknown,
): error is EngineClosedError {
  return error instanceof EngineClosedError;
}
