import { EngineRemoteWorkflowError } from "./engineRemoteWorkflowError";

/** Whether the engine answered with the error `code`. */
export function hasEngineCode(error: unknown, code: string): boolean {
  return error instanceof Error && error.message.includes(`[${code}]`);
}

/** The engine knows that this install's device was removed from the account. */
export function isDeviceRemovedError(error: unknown): boolean {
  return hasEngineCode(error, "device_removed");
}

/**
 * Somebody has removed a device, so a folder needs a new key before it is shared with
 * them again. It got none, and nothing was shared.
 */
export function isFolderKeyNotRenewedError(error: unknown): boolean {
  return (
    error instanceof EngineRemoteWorkflowError &&
    error.errorCode === "folder_key_not_renewed"
  );
}
