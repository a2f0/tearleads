import {
  type ShareFailureReason,
  shareFailureReason,
} from "@tearleads/client-sdk/engine-workflows";
import { EXPLORER_LABELS } from "../labels";

const SHARE_FAILURES: Readonly<Record<ShareFailureReason, string>> = {
  folder_key_not_renewed:
    EXPLORER_LABELS.containerInfoShareToUserNeedsNewFolderKey,
  other_group_name: EXPLORER_LABELS.containerInfoShareToGroupNameMismatch,
  own_device:
    "This device cannot sign for your account: it was removed, or is not enrolled yet. Nothing was shared; share from another device.",
  payment_required:
    "This organization needs a subscription before it can share more. Nothing was shared; see Billing in Org Manager.",
  saved_change:
    "An earlier change to this organization has no answer yet; it may be this same share. Nothing new was sent. Open Groups in Org Manager to repeat or drop that change.",
  unanswered:
    "No answer came back, so the folder may be shared already. Reload to check, or share it again.",
  unverified_recipient:
    EXPLORER_LABELS.containerInfoShareToUserNeedsIdentityLink,
};

/** What to tell the user about a failed share, or null if the reason is only logged. */
export function shareFailureLabel(error: unknown): string | null {
  const reason = shareFailureReason(error);
  return reason && SHARE_FAILURES[reason];
}
