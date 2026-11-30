/** A Node error's `code`, such as "ENOENT"; undefined for anything else. */
export function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
