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
