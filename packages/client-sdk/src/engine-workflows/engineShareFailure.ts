import {
  GroupShareNameMismatchError,
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
} from "../data/principals/principalMutationJournalRecord";
import { UnverifiedUserIdentityError } from "../data/trustedUserIdentity/admission";
import {
  EngineRemoteWorkflowError,
  isRemoteWorkflowOutcomeAmbiguous,
} from "./engineRemoteWorkflowError";
import { OwnDeviceError } from "./org/engineOrgSigner";

/** Why a folder was not shared, where the user can do something about it. */
export type ShareFailureReason =
  /** The recipient removed a device, and the folder got no new key since. */
  | "folder_key_not_renewed"
  /** The group is not called what the user chose it by. */
  | "other_group_name"
  /** This device was removed from the account, or is not enrolled yet. */
  | "own_device"
  | "payment_required"
  /** An earlier change to the organization has to be settled first. */
  | "saved_change"
  /** No answer came back, so the folder may be shared all the same. */
  | "unanswered"
  /** This user has not verified the recipient, and no member vouches for them. */
  | "unverified_recipient";

function reasonOfCode(error: unknown): ShareFailureReason | null {
  if (!(error instanceof EngineRemoteWorkflowError)) return null;
  switch (error.errorCode) {
    case "device_removed":
    case "enrollment_required":
      return "own_device";
    case "folder_key_not_renewed":
    case "payment_required":
      return error.errorCode;
    default:
      return null;
  }
}

/**
 * The server refused a request. That was not one after the share, since a share that the
 * server has does not fail any more. Only one before it can have changed something: the
 * folder gets a new key first if it needs one.
 */
function isRefused(error: unknown): boolean {
  const status =
    error instanceof EngineRemoteWorkflowError ? error.status : null;
  return status !== null && status >= 400 && status < 500;
}

/** The reason to tell the user, or null if there is only one for the log. */
export function shareFailureReason(error: unknown): ShareFailureReason | null {
  if (error instanceof UnverifiedUserIdentityError) {
    return "unverified_recipient";
  }
  if (error instanceof GroupShareNameMismatchError) return "other_group_name";
  if (error instanceof OwnDeviceError) return "own_device";
  if (error instanceof PendingPrincipalMutationError) return "saved_change";
  const isUnanswered =
    error instanceof PrincipalMutationOutcomeUnknownError ||
    (isRemoteWorkflowOutcomeAmbiguous(error) && !isRefused(error));
  return reasonOfCode(error) ?? (isUnanswered ? "unanswered" : null);
}
