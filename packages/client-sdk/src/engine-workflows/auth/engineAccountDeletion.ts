import {
  type AccountDeletionStatus,
  type DeleteAccountInput,
  type DeleteAccountResult,
  deleteAccount as deleteAccountViaSession,
  getAccountDeletionStatus as getAccountDeletionStatusViaSession,
} from "../../client/session/accountDeletion";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { endEngineSignIn } from "./engineAuthSessionHelpers";

export { AccountDeletedError } from "@tearleads/api-client";
export {
  type AccountDeletionBlockingOrganization,
  type AccountDeletionPersonalBilling,
  AccountDeletionRequestError,
  type AccountDeletionStatus,
  type DeleteAccountInput,
  type DeleteAccountResult,
} from "../../client/session/accountDeletion";

export interface DeleteAccountViaEngineOptions {
  readonly client?: EngineClient | undefined;
}

/** Preflight status for deleting the signed-in account. */
export function getAccountDeletionStatus(
  tearleads: Pick<Tearleads, "session">,
): Promise<AccountDeletionStatus> {
  return getAccountDeletionStatusViaSession(tearleads);
}

/**
 * Permanently deletes the signed-in account, clears local session auth, and
 * stops the Rust sync engine session when `options.client` is provided — only
 * if no identity switch or newer sign-in superseded the session while the
 * deletion request was in flight.
 */
export async function deleteAccount(
  tearleads: Pick<Tearleads, "identity" | "session">,
  input?: DeleteAccountInput,
  options?: DeleteAccountViaEngineOptions,
): Promise<DeleteAccountResult> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  let subsequentSignInOccurred = false;
  const unsubscribe = tearleads.session.subscribe(() => {
    if (!sameSignIn() && tearleads.session.isAuthenticated) {
      subsequentSignInOccurred = true;
    }
  });
  try {
    const result = await deleteAccountViaSession(tearleads, input);
    if (
      options?.client &&
      tearleads.identity.snapshot === identitySnapshot &&
      !subsequentSignInOccurred &&
      !tearleads.session.isAuthenticated
    ) {
      endEngineSignIn(options.client);
    }
    return result;
  } finally {
    unsubscribe();
  }
}
