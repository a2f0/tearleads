/** Whether the engine answered with the error `code`. */
export function hasEngineCode(error: unknown, code: string): boolean {
  return error instanceof Error && error.message.includes(`[${code}]`);
}

/** The engine knows that this install's device was removed from the account. */
export function isDeviceRemovedError(error: unknown): boolean {
  return hasEngineCode(error, "device_removed");
}
