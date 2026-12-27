import type { DeleteAccountResult } from "@tearleads/client-sdk/engine-workflows";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";

export function DeleteAccountLocalCleanupFailedView({
  message,
  onRetry,
}: {
  readonly message: string;
  readonly onRetry: () => void;
}) {
  return (
    <div className="delete-account-section">
      <MiniAppNoticeBanner
        description="Your Tearleads account has already been permanently deleted on the server. Local keys or data on this device could not be completely removed yet."
        title="Account deleted — finish local cleanup"
        tone="warning"
      />
      <MiniAppStatus role="alert" tone="error">
        {message}
      </MiniAppStatus>
      <MiniAppToolbar wrap>
        <MiniAppButton onClick={onRetry} type="button" variant="danger">
          Retry local cleanup
        </MiniAppButton>
      </MiniAppToolbar>
    </div>
  );
}

export function DeleteAccountReceiptView({
  onDismissToGeneral,
  onStartFresh,
  result,
  warnings,
  wasLastIdentity,
}: {
  readonly onDismissToGeneral: () => void;
  readonly onStartFresh: () => void;
  readonly result: DeleteAccountResult;
  readonly warnings: readonly string[];
  readonly wasLastIdentity: boolean;
}) {
  const sharedCount = result.disabledSharedOrganizationIds.length;

  return (
    <div className="delete-account-section">
      <MiniAppNoticeBanner
        description="Your Tearleads account has been permanently deleted and this identity’s local keys, database, and stored files have been removed from this device."
        title="Account permanently deleted"
        tone="info"
      />
      <ul className="delete-account-list">
        <li>
          Personal organization data{" "}
          {result.personalOrganizationPurged
            ? "has been permanently purged."
            : "has been cleared."}
        </li>
        {result.stripeSubscriptionCancelled && (
          <li>
            Your active subscription has been scheduled to cancel at the end of
            the current billing period.
          </li>
        )}
        {sharedCount > 0 && (
          <li>
            Your membership was removed from {sharedCount}{" "}
            {sharedCount === 1 ? "shared organization" : "shared organizations"}
            .
          </li>
        )}
        <li>
          A deleted-account tombstone and public signing key fingerprints remain
          so historical signatures stay verifiable and your fingerprint cannot
          be reused.
        </li>
      </ul>
      {warnings.length > 0 && (
        <MiniAppStatus role="alert" tone="error">
          {warnings.join(" ")}
        </MiniAppStatus>
      )}
      <MiniAppToolbar wrap>
        {wasLastIdentity ? (
          <>
            <MiniAppButton onClick={onStartFresh} type="button">
              Start fresh
            </MiniAppButton>
            <MiniAppButton
              onClick={onDismissToGeneral}
              type="button"
              variant="ghost"
            >
              Back to Identity Manager
            </MiniAppButton>
          </>
        ) : (
          <MiniAppButton onClick={onDismissToGeneral} type="button">
            Back to Identity Manager
          </MiniAppButton>
        )}
      </MiniAppToolbar>
    </div>
  );
}
