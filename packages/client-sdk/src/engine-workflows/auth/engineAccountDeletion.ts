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
 * stops the Rust sync engine session when `options.client` is provided.
 */
export async function deleteAccount(
  tearleads: Pick<Tearleads, "session">,
  input?: DeleteAccountInput,
  options?: DeleteAccountViaEngineOptions,
): Promise<DeleteAccountResult> {
  const result = await deleteAccountViaSession(tearleads, input);
  if (options?.client) {
    endEngineSignIn(options.client);
  }
  return result;
}
