import {
  type ShareFailureReason,
  shareFailureReason,
} from "@tearleads/client-sdk/engine-workflows";
import { EXPLORER_LABELS } from "../labels";

const SHARE_FAILURES: Readonly<Record<ShareFailureReason, string>> = {
  folder_key_not_renewed:
    EXPLORER_LABELS.containerInfoShareToUserNeedsNewFolderKey,
  other_group_name: EXPLORER_LABELS.containerInfoShareToGroupNameMismatch,
  own_device: EXPLORER_LABELS.containerInfoShareFromOtherDevice,
  payment_required: EXPLORER_LABELS.containerInfoShareNeedsPayment,
  saved_change: EXPLORER_LABELS.containerInfoShareWaitsForSavedChange,
  unanswered: EXPLORER_LABELS.containerInfoShareUnanswered,
  unverified_recipient:
    EXPLORER_LABELS.containerInfoShareToUserNeedsIdentityLink,
};

/** What to tell the user about a failed share, or null if the reason is only logged. */
export function shareFailureLabel(error: unknown): string | null {
  const reason = shareFailureReason(error);
  return reason && SHARE_FAILURES[reason];
}
