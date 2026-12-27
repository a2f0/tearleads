import { useCompactRoutedMode } from "@tearleads/windowing";
import { useCallback, useEffect, useState } from "react";
import { AccountBootstrapProgressPanel } from "../../components/identity/AccountBootstrapProgressPanel";
import { RecoveryKeyBackupConfirmation } from "../../components/identity/recovery-key/RecoveryKeyBackupConfirmation";
import {
  MiniAppRoot,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { DestroyKeyPackageConfirmationDialog } from "../../components/shared/DestroyKeyPackageConfirmationDialog";
import { LogoutConfirmationDialog } from "../../components/shared/LogoutConfirmationDialog";
import { useAutoProvisioningStatus } from "../../identity/autoProvisioningStatus";
import { useAccountBootstrapProgress } from "../../identity/useAccountBootstrapProgress";
import "./IdentityManager.css";
import { IdentityManagerDeleteAccountSection } from "./delete-account/IdentityManagerDeleteAccountSection";
import {
  type DeleteAccountFlow,
  useDeleteAccountFlow,
} from "./delete-account/useDeleteAccountFlow";
import { IdentityManagerDevicesSection } from "./devices/IdentityManagerDevicesSection";
import { CURRENT_SESSION_MUTATION_ID } from "./IdentityManagerConstants";
import { useIdentityManager } from "./IdentityManagerController";
import { useIdentityManagerSidebarPanel } from "./IdentityManagerSidebar";
import { IdentityManagerMenu } from "./menu/IdentityManagerMenu";
import { IdentityManagerGeneralSection } from "./panels/IdentityManagerGeneralSection";
import { IdentityManagerLocalDataSection } from "./panels/IdentityManagerLocalDataSection";
import { IdentityManagerPinCodeSection } from "./panels/IdentityManagerPinCodeSection";
import { IdentityManagerRecoveryKeySection } from "./panels/IdentityManagerRecoveryKeySection";
import { IdentityManagerSignInGate } from "./panels/IdentityManagerSignInGate";
import type { IdentityManagerView } from "./routes";
import { SessionDetailSection } from "./sessions/IdentityManagerSessionDetail";
import { SessionsSection } from "./sessions/IdentityManagerSessions";
import { IdentitySwitcher } from "./switcher/IdentitySwitcher";
import { useIdentityManagerLogoutAction } from "./toolbar/useIdentityManagerLogoutAction";
import { IdentityManagerTwoFactorSection } from "./two-factor/IdentityManagerTwoFactorSection";
import { useIdentityManagerRoute } from "./useIdentityManagerRoute";

type IdentityManagerModel = ReturnType<typeof useIdentityManager>;

function ActiveSessionsSection({
  locked,
  model,
  onOpenSessionDetail,
}: {
  locked: boolean;
  model: IdentityManagerModel;
  onOpenSessionDetail: (sessionId: string) => void;
}) {
  const { canManageSessions, sessionList, sessionMutations } = model;

  if (!canManageSessions) {
    return (
      <IdentityManagerSignInGate
        message="Log in to view and manage active sessions."
        model={model}
        title="Active Sessions"
      />
    );
  }

  return (
    <SessionsSection
      handleEndSession={(session) =>
        locked ? Promise.resolve() : sessionMutations.endSession(session)
      }
      loadingSessions={sessionList.loadingSessions}
      mutatingSessionId={
        locked
          ? CURRENT_SESSION_MUTATION_ID
          : sessionMutations.mutatingSessionId
      }
      onOpenSessionDetail={onOpenSessionDetail}
      sessionError={sessionList.sessionError}
      sessions={sessionList.sessions}
    />
  );
}

function IdentityManagerSectionContent({
  deleteAccount,
  model,
  onOpenSessionDetail,
  view,
}: {
  deleteAccount: DeleteAccountFlow;
  model: IdentityManagerModel;
  onOpenSessionDetail: (sessionId: string) => void;
  view: Exclude<IdentityManagerView, "menu">;
}) {
  if (view === "recovery-key") {
    return <IdentityManagerRecoveryKeySection locked={deleteAccount.locked} />;
  }

  if (view === "pin-lock") {
    return <IdentityManagerPinCodeSection locked={deleteAccount.locked} />;
  }

  if (view === "two-factor") {
    return <IdentityManagerTwoFactorSection model={model} />;
  }

  if (view === "devices") {
    if (!model.canManageSessions) {
      return (
        <IdentityManagerSignInGate
          message="Log in to view, rename, pair, and remove devices."
          model={model}
          title="Devices"
        />
      );
    }
    return <IdentityManagerDevicesSection />;
  }

  if (view === "local-data") {
    return <IdentityManagerLocalDataSection />;
  }

  if (view === "delete-account") {
    return (
      <IdentityManagerDeleteAccountSection flow={deleteAccount} model={model} />
    );
  }

  if (view === "active-sessions") {
    return (
      <ActiveSessionsSection
        locked={deleteAccount.locked}
        model={model}
        onOpenSessionDetail={onOpenSessionDetail}
      />
    );
  }

  return (
    <IdentityManagerGeneralSection
      locked={deleteAccount.locked}
      model={model}
    />
  );
}

function IdentityManagerDialogs({
  model,
}: {
  readonly model: IdentityManagerModel;
}) {
  const {
    identityMutations,
    isDestroyKeyPackageDialogOpen,
    logoutBusy,
    logoutDialog,
    logoutWipesLocalData,
    onConfirmLogout,
  } = model;

  return (
    <>
      {isDestroyKeyPackageDialogOpen && (
        <DestroyKeyPackageConfirmationDialog
          busy={identityMutations.destroying}
          error={identityMutations.destroyError}
          isOpen={isDestroyKeyPackageDialogOpen}
          onCancel={identityMutations.closeDestroyKeyPackageDialog}
          onConfirm={identityMutations.confirmDestroyKeyPackage}
        />
      )}
      {logoutDialog.isOpen && (
        // Mount only while open so the dialog's keep-local-data checkbox resets
        // to its safe default (checked) on every open — a cancelled "wipe"
        // choice must not silently persist into the next logout.
        <LogoutConfirmationDialog
          alwaysWipesLocalData={logoutWipesLocalData}
          busy={logoutBusy}
          isOpen={logoutDialog.isOpen}
          onCancel={logoutDialog.closeLogoutDialog}
          onConfirm={onConfirmLogout}
        />
      )}
    </>
  );
}

function IdentityManagerMainContent({
  canManageSessions,
  deleteAccount,
  model,
  onClearSelectedSession,
  onOpenSessionDetail,
  selectedSession,
  setView,
  view,
}: {
  readonly canManageSessions: boolean;
  readonly deleteAccount: DeleteAccountFlow;
  readonly model: IdentityManagerModel;
  readonly onClearSelectedSession: () => void;
  readonly onOpenSessionDetail: (sessionId: string) => void;
  readonly selectedSession:
    | IdentityManagerModel["sessionList"]["sessions"][number]
    | null;
  readonly setView: (view: IdentityManagerView) => void;
  readonly view: IdentityManagerView;
}) {
  const { sessionMutations } = model;
  if (view === "active-sessions" && canManageSessions && selectedSession) {
    return (
      <SessionDetailSection
        handleEndSession={(session) =>
          deleteAccount.locked
            ? Promise.resolve()
            : sessionMutations.endSession(session)
        }
        mutatingSessionId={
          deleteAccount.locked
            ? CURRENT_SESSION_MUTATION_ID
            : sessionMutations.mutatingSessionId
        }
        onBack={onClearSelectedSession}
        session={selectedSession}
      />
    );
  }
  if (view === "menu") {
    return <IdentityManagerMenu setView={setView} />;
  }
  return (
    <IdentityManagerSectionContent
      deleteAccount={deleteAccount}
      model={model}
      onOpenSessionDetail={onOpenSessionDetail}
      view={view}
    />
  );
}

function IdentityManagerLayout(model: IdentityManagerModel) {
  const {
    canManageSessions,
    identityMutations,
    identitySwitcher,
    logoutDialog,
    sessionList,
    sessionMutations,
  } = model;
  const route = useIdentityManagerRoute();
  const compactRoutedMode = useCompactRoutedMode();
  const view: IdentityManagerView =
    route.isRouted && !compactRoutedMode && route.view === "menu"
      ? "general"
      : route.view;
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const selectedSession =
    sessionList.sessions.find(
      (candidate) => candidate.id === selectedSessionId,
    ) ?? null;
  const hasSelectedSession = selectedSession !== null;

  useEffect(() => {
    if (
      selectedSessionId !== null &&
      (view !== "active-sessions" || !canManageSessions || !hasSelectedSession)
    ) {
      setSelectedSessionId(null);
    }
  }, [canManageSessions, hasSelectedSession, selectedSessionId, view]);

  const clearSessions = useCallback(
    () => sessionList.setSessions([]),
    [sessionList.setSessions],
  );
  const dismissDeleteAccountToGeneral = useCallback(
    () => route.setView("general"),
    [route.setView],
  );
  const deleteAccount = useDeleteAccountFlow({
    canManageSessions,
    clearSessions,
    isActiveView: view === "delete-account",
    onDismissToGeneral: dismissDeleteAccountToGeneral,
  });

  useIdentityManagerSidebarPanel({ setView: route.setView, view });
  useIdentityManagerLogoutAction({
    disabled:
      deleteAccount.locked ||
      model.identity.identityTransitionInFlight ||
      identityMutations.identityBusy !== null ||
      sessionMutations.mutatingSessionId !== null,
    isAuthenticated: model.session.isAuthenticated,
    onLogout: logoutDialog.requestLogout,
  });

  return (
    <MiniAppRoot className="identity-manager">
      <IdentitySwitcher
        switcher={
          deleteAccount.locked
            ? { ...identitySwitcher, busy: true }
            : identitySwitcher
        }
      />
      <div className="identity-manager-main">
        {model.logoutNotice && (
          <MiniAppStatus role="alert" tone="error">
            {model.logoutNotice}
          </MiniAppStatus>
        )}
        <IdentityManagerMainContent
          canManageSessions={canManageSessions}
          deleteAccount={deleteAccount}
          model={model}
          onClearSelectedSession={() => setSelectedSessionId(null)}
          onOpenSessionDetail={setSelectedSessionId}
          selectedSession={selectedSession}
          setView={route.setView}
          view={view}
        />
      </div>
      <IdentityManagerDialogs model={model} />
    </MiniAppRoot>
  );
}

export function IdentityManager() {
  const model = useIdentityManager();
  const progress = useAccountBootstrapProgress();
  const { onboarding } = useAutoProvisioningStatus();
  if (onboarding && progress) {
    return (
      <MiniAppRoot className="identity-manager">
        <AccountBootstrapProgressPanel progress={progress} />
      </MiniAppRoot>
    );
  }
  if (model.backupPrompt.pending) {
    // A just-created identity holds Identity Manager until its recovery key
    // is backed up, as onboarding holds the first one.
    return (
      <MiniAppRoot className="identity-manager">
        <RecoveryKeyBackupConfirmation onConfirm={model.backupPrompt.confirm} />
      </MiniAppRoot>
    );
  }
  return <IdentityManagerLayout {...model} />;
}
