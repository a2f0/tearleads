import type { DeleteAccountResult } from "@tearleads/client-sdk/engine-workflows";
import {
  MiniAppButton,
  MiniAppNoticeBanner,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";

function DeleteAccountRecoveryNotice({
  actionLabel,
  busy = false,
  danger = false,
  description,
  message,
  onAction,
  secondaryAction,
  title,
}: {
  readonly actionLabel: string;
  readonly busy?: boolean;
  readonly danger?: boolean;
  readonly description: string;
  readonly message: string;
  readonly onAction: () => void;
  readonly secondaryAction?:
    | { readonly label: string; readonly onClick: () => void }
    | undefined;
  readonly title: string;
}) {
  return (
    <div className="delete-account-section">
      <MiniAppNoticeBanner
        description={description}
        title={title}
        tone="warning"
      />
      <MiniAppStatus role="alert" tone="error">
        {message}
      </MiniAppStatus>
      <MiniAppToolbar wrap>
        <MiniAppButton
          disabled={busy}
          loading={busy}
          onClick={onAction}
          type="button"
          variant={danger ? "danger" : "default"}
        >
          {actionLabel}
        </MiniAppButton>
        {secondaryAction && (
          <MiniAppButton
            disabled={busy}
            onClick={secondaryAction.onClick}
            type="button"
          >
            {secondaryAction.label}
          </MiniAppButton>
        )}
      </MiniAppToolbar>
    </div>
  );
}

export function DeleteAccountOutcomeUnknownView({
  canSwitchBack,
  checking,
  message,
  onCheckStatus,
  onSwitchBack,
  switching = false,
  targetMismatch,
}: {
  readonly canSwitchBack: boolean;
  readonly checking: boolean;
  readonly message: string;
  readonly onCheckStatus: () => void;
  readonly onSwitchBack: () => void;
  readonly switching?: boolean;
  readonly targetMismatch: boolean;
}) {
  const effectiveMessage =
    targetMismatch && !canSwitchBack
      ? `${message} Reload the app to resume if the account is no longer on this device.`
      : message;
  const actionLabel = checking
    ? "Checking account status..."
    : switching
      ? "Switching account..."
      : "Check account status";
  return (
    <DeleteAccountRecoveryNotice
      actionLabel={actionLabel}
      busy={checking || switching}
      description="The server may have already permanently deleted your account before the connection ended."
      message={effectiveMessage}
      onAction={onCheckStatus}
      secondaryAction={
        canSwitchBack
          ? { label: "Switch back to account", onClick: onSwitchBack }
          : undefined
      }
      title="Account deletion status unknown"
    />
  );
}

export function DeleteAccountLocalCleanupFailedView({
  busy = false,
  message,
  onRetry,
}: {
  readonly busy?: boolean;
  readonly message: string;
  readonly onRetry: () => void;
}) {
  return (
    <DeleteAccountRecoveryNotice
      actionLabel="Retry local cleanup"
      busy={busy}
      danger
      description="Your Tearleads account has already been permanently deleted on the server. Local keys or data on this device could not be completely removed yet."
      message={message}
      onAction={onRetry}
      title="Account deleted — finish local cleanup"
    />
  );
}

export function DeleteAccountReceiptView({
  onDismissToGeneral,
  onStartFresh,
  resetError = null,
  result,
  warnings,
  wasLastIdentity,
}: {
  readonly onDismissToGeneral: () => void;
  readonly onStartFresh: () => void;
  readonly resetError?: string | null;
  readonly result: DeleteAccountResult | null;
  readonly warnings: readonly string[];
  readonly wasLastIdentity: boolean;
}) {
  const sharedCount = result?.disabledSharedOrganizationIds.length ?? 0;

  return (
    <div className="delete-account-section">
      <MiniAppNoticeBanner
        description="Your Tearleads account has been permanently deleted and this identity’s local keys, database, and stored files have been removed from this device."
        title="Account permanently deleted"
        tone="info"
      />
      <ul className="delete-account-list">
        {result ? (
          <>
            <li>
              Personal organization data{" "}
              {result.personalOrganizationPurged
                ? "has been permanently purged."
                : "has been cleared."}
            </li>
            {result.stripeSubscriptionCancelled && (
              <li>
                Your active subscription has been scheduled to cancel at the end
                of the current billing period.
              </li>
            )}
            {sharedCount > 0 && (
              <li>
                Your membership was removed from {sharedCount}{" "}
                {sharedCount === 1
                  ? "shared organization"
                  : "shared organizations"}
                .
              </li>
            )}
          </>
        ) : (
          <li>
            Personal organization cleanup and any Tearleads-managed billing
            cancellation were processed on the server. If you had an active
            subscription, check your billing email or provider to confirm its
            status.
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
      {resetError && (
        <MiniAppStatus role="alert" tone="error">
          {resetError}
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
