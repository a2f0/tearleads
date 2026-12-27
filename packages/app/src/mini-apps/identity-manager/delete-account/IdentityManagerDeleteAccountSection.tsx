import type { PropsWithChildren } from "react";
import {
  MiniAppButton,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import type { useIdentityManager } from "../IdentityManagerController";
import { IdentityManagerSignInGate } from "../panels/IdentityManagerSignInGate";
import { DeleteAccountConfirmationDialog } from "./DeleteAccountConfirmationDialog";
import { DeleteAccountReadyView } from "./DeleteAccountReadyView";
import {
  DeleteAccountLocalCleanupFailedView,
  DeleteAccountOutcomeUnknownView,
  DeleteAccountReceiptView,
} from "./DeleteAccountReceiptView";
import type { DeleteAccountFlow } from "./useDeleteAccountFlow";

const TITLE = "Delete Account";

function DeleteAccountSectionFrame({ children }: PropsWithChildren) {
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>{TITLE}</h2>
      </MiniAppSectionHeading>
      {children}
    </MiniAppSection>
  );
}

function DeleteAccountReadyOrDeletingBody({
  flow,
}: {
  readonly flow: DeleteAccountFlow;
}) {
  const { state } = flow;
  if (state.status !== "ready" && state.status !== "deleting") {
    return null;
  }
  const confirmationOpen =
    state.status === "deleting" || state.confirmationOpen;
  const inlineError =
    state.status === "ready" && !state.confirmationOpen
      ? state.actionError
      : null;
  const dialogError =
    state.status === "ready" && state.confirmationOpen
      ? state.actionError
      : null;

  return (
    <>
      <DeleteAccountReadyView
        acknowledgedNativeSubscription={state.acknowledgedNativeSubscription}
        actionError={inlineError}
        deletionStatus={state.deletionStatus}
        onOpenConfirmation={flow.openConfirmation}
        onRefresh={() => void flow.refreshStatus()}
        onToggleNativeAcknowledgement={flow.setNativeAcknowledgement}
      />
      <DeleteAccountConfirmationDialog
        acknowledgeActiveNativeSubscription={
          state.acknowledgedNativeSubscription
        }
        busy={state.status === "deleting"}
        error={dialogError}
        isOpen={confirmationOpen}
        onCancel={flow.closeConfirmation}
        onConfirm={(input) => void flow.confirmDelete(input)}
        requiresTwoFactor={state.deletionStatus.requiresTwoFactor}
        willCancelStripeSubscription={
          state.deletionStatus.personalBilling.canCancelDirectly
        }
      />
    </>
  );
}

export function IdentityManagerDeleteAccountSection({
  flow,
  model,
}: {
  readonly flow: DeleteAccountFlow;
  readonly model: ReturnType<typeof useIdentityManager>;
}) {
  const { state } = flow;
  switch (state.status) {
    case "deleted":
      return (
        <DeleteAccountSectionFrame>
          <DeleteAccountReceiptView
            onDismissToGeneral={flow.dismissToGeneral}
            onStartFresh={flow.startFresh}
            resetError={state.resetError}
            result={state.result}
            warnings={state.warnings}
            wasLastIdentity={state.wasLastIdentity}
          />
        </DeleteAccountSectionFrame>
      );
    case "local-cleanup-failed":
      return (
        <DeleteAccountSectionFrame>
          <DeleteAccountLocalCleanupFailedView
            busy={model.identity.identityTransitionInFlight}
            message={state.message}
            onRetry={flow.retryLocalCleanup}
          />
        </DeleteAccountSectionFrame>
      );
    case "outcome-unknown":
      return (
        <DeleteAccountSectionFrame>
          <DeleteAccountOutcomeUnknownView
            canSwitchBack={flow.canSwitchBackToTarget}
            checking={state.checkingRequestId !== null}
            message={state.message}
            onCheckStatus={() => void flow.checkOutcome()}
            onSwitchBack={() => void flow.switchToTargetIdentity()}
            switching={model.identity.identityTransitionInFlight}
            targetMismatch={flow.outcomeTargetMismatch}
          />
        </DeleteAccountSectionFrame>
      );
    case "cleaning-local":
      return (
        <DeleteAccountSectionFrame>
          <MiniAppStatus busy>
            Account deleted on the server. Removing local keys and data from
            this device...
          </MiniAppStatus>
        </DeleteAccountSectionFrame>
      );
    case "signed-out":
      if (!model.canManageSessions) {
        const noticeForCurrent =
          state.notice?.signingFingerprint === model.identity.signingFingerprint
            ? state.notice.message
            : null;
        return (
          <IdentityManagerSignInGate
            message={
              noticeForCurrent ??
              "Log in with your identity or recovery key to review and permanently delete your account."
            }
            model={model}
            title={TITLE}
          />
        );
      }
      return (
        <DeleteAccountSectionFrame>
          <MiniAppStatus busy>
            Loading account deletion details...
          </MiniAppStatus>
        </DeleteAccountSectionFrame>
      );
    case "loading-status":
      return (
        <DeleteAccountSectionFrame>
          <MiniAppStatus busy>
            Loading account deletion details...
          </MiniAppStatus>
        </DeleteAccountSectionFrame>
      );
    case "load-error":
      return (
        <DeleteAccountSectionFrame>
          <MiniAppStatus role="alert" tone="error">
            {state.message}
          </MiniAppStatus>
          <MiniAppToolbar wrap>
            <MiniAppButton
              onClick={() => void flow.refreshStatus()}
              type="button"
            >
              Try again
            </MiniAppButton>
          </MiniAppToolbar>
        </DeleteAccountSectionFrame>
      );
    case "ready":
    case "deleting":
      return (
        <DeleteAccountSectionFrame>
          <DeleteAccountReadyOrDeletingBody flow={flow} />
        </DeleteAccountSectionFrame>
      );
  }
}
