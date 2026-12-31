import {
  useCompactRoutedMode,
  useMiniAppRouteSegments,
} from "@tearleads/windowing";
import { useCallback } from "react";
import { AccountBootstrapProgressPanel } from "../../components/identity/AccountBootstrapProgressPanel";
import { RecoveryKeyBackupConfirmation } from "../../components/identity/recovery-key/RecoveryKeyBackupConfirmation";
import {
  MiniAppRoot,
  MiniAppSection,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { useMiniAppDetailBackAction } from "../../components/mini-app/useMiniAppDetailBackAction";
import { DestroyKeyPackageConfirmationDialog } from "../../components/shared/DestroyKeyPackageConfirmationDialog";
import { LogoutConfirmationDialog } from "../../components/shared/LogoutConfirmationDialog";
import { useAutoProvisioningStatus } from "../../identity/autoProvisioningStatus";
import { useAccountBootstrapProgress } from "../../identity/onboarding/useAccountBootstrapProgress";
import { chromeOwnsRouteBackedDetailBack } from "../../navigation/routeBackedDetailBack";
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
import type { IdentityManagerSection, IdentityManagerView } from "./routes";
import { SessionDetailSection } from "./sessions/IdentityManagerSessionDetail";
import { SessionsSection } from "./sessions/IdentityManagerSessions";
import {
  type OpenSession,
  useOpenSession,
} from "./sessions/useIdentityManagerSessionList";
import { IdentitySwitcher } from "./switcher/IdentitySwitcher";
import { useIdentityManagerLogoutAction } from "./toolbar/useIdentityManagerLogoutAction";
import { IdentityManagerTwoFactorSection } from "./two-factor/IdentityManagerTwoFactorSection";
import { useIdentityManagerRoute } from "./useIdentityManagerRoute";

type IdentityManagerModel = ReturnType<typeof useIdentityManager>;
type IdentityManagerNavigation = ReturnType<typeof useIdentityManagerRoute>;

function ActiveSessionsSection({
  locked,
  model,
  onOpenSessionDetail,
  openSession,
}: {
  locked: boolean;
  model: IdentityManagerModel;
  onOpenSessionDetail: (sessionId: string) => void;
  openSession: OpenSession;
}) {
  const { canManageSessions, sessionList, sessionMutations } = model;
  const handleEndSession: typeof sessionMutations.endSession = (session) =>
    locked ? Promise.resolve() : sessionMutations.endSession(session);
  const mutatingSessionId = locked
    ? CURRENT_SESSION_MUTATION_ID
    : sessionMutations.mutatingSessionId;

  if (!canManageSessions) {
    return (
      <IdentityManagerSignInGate
        message="Log in to view and manage active sessions."
        model={model}
        title="Active Sessions"
      />
    );
  }

  if (openSession.status === "loading") {
    return (
      <MiniAppSection>
        <MiniAppStatus>Loading session...</MiniAppStatus>
      </MiniAppSection>
    );
  }

  if (openSession.status === "open") {
    return (
      <SessionDetailSection
        handleEndSession={handleEndSession}
        mutatingSessionId={mutatingSessionId}
        session={openSession.session}
      />
    );
  }

  return (
    <SessionsSection
      handleEndSession={handleEndSession}
      loadingSessions={sessionList.loadingSessions}
      mutatingSessionId={mutatingSessionId}
      onOpenSessionDetail={onOpenSessionDetail}
      sessionError={sessionList.sessionError}
      sessions={sessionList.sessions}
    />
  );
}

function IdentityManagerSectionContent({
  deleteAccount,
  model,
  navigation,
  openSession,
  view,
}: {
  deleteAccount: DeleteAccountFlow;
  model: IdentityManagerModel;
  navigation: IdentityManagerNavigation;
  openSession: OpenSession;
  view: IdentityManagerSection;
}) {
  if (view === "recovery-key") {
    return (
      <IdentityManagerRecoveryKeySection
        activeTab={navigation.recoveryKeyTab}
        locked={deleteAccount.locked}
        selectTab={navigation.selectRecoveryKeyTab}
      />
    );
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
        onOpenSessionDetail={navigation.openSession}
        openSession={openSession}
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

/**
 * The open session, with the way back to the list where the host has none of
 * its own to offer (see chromeOwnsRouteBackedDetailBack).
 */
function useRoutedSession(
  model: IdentityManagerModel,
  navigation: IdentityManagerNavigation,
): OpenSession {
  const { canGoBack } = useMiniAppRouteSegments("identity-manager");
  const openSession = useOpenSession({
    canManageSessions: model.canManageSessions,
    closeSession: navigation.closeSession,
    sessionError: model.sessionList.sessionError,
    sessionId: navigation.openSessionId,
    sessions: model.sessionList.sessions,
  });
  useMiniAppDetailBackAction(
    openSession.status !== "closed" &&
      chromeOwnsRouteBackedDetailBack({ historyCanGoBack: canGoBack })
      ? { label: "Back", onBack: navigation.closeSession }
      : null,
  );
  return openSession;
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
  const navigation = useIdentityManagerRoute();
  const { setView } = navigation;
  const compactRoutedMode = useCompactRoutedMode();
  const view: IdentityManagerView =
    navigation.isRouted && !compactRoutedMode && navigation.view === "menu"
      ? "general"
      : navigation.view;
  const openSession = useRoutedSession(model, navigation);

  const clearSessions = useCallback(
    () => sessionList.setSessions([]),
    [sessionList.setSessions],
  );
  const dismissDeleteAccountToGeneral = useCallback(
    () => setView("general"),
    [setView],
  );
  const deleteAccount = useDeleteAccountFlow({
    canManageSessions,
    clearSessions,
    isActiveView: view === "delete-account",
    onDismissToGeneral: dismissDeleteAccountToGeneral,
  });

  useIdentityManagerSidebarPanel({ setView, view });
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
        {view === "menu" ? (
          <IdentityManagerMenu setView={setView} />
        ) : (
          <IdentityManagerSectionContent
            deleteAccount={deleteAccount}
            model={model}
            navigation={navigation}
            openSession={openSession}
            view={view}
          />
        )}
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
