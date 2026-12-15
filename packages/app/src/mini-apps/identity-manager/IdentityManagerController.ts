import type { EngineClient, UserSession } from "@tearleads/client-sdk";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback, useMemo, useState } from "react";
import {
  type LogoutOptions,
  resolveLogoutOptions,
  runConfirmedLogout,
  useLogoutConfirmationDialogState,
} from "../../components/shared/useLogoutConfirmation";
import { holdsDeviceKeyOnly } from "../../identity/autoAuthentication";
import {
  type RegisterCurrentIdentityResult,
  useRegisterCurrentIdentity,
} from "../../identity/useRegisterCurrentIdentity";
import {
  type CryptoSessionContextValue,
  useCryptoSession,
} from "../../providers/crypto/CryptoSessionProvider";
import { useDatabase } from "../../providers/db/DatabaseProvider";
import {
  type EngineHostContextValue,
  useOptionalEngineHost,
} from "../../providers/engine/EngineProvider";
import {
  logoutRemoteViaEngine,
  revokeEngineSession,
} from "../../providers/engine/engineAuthActions";
import { waitForEngineClientForLogout } from "../../providers/engine/engineDeviceIdentityHelpers";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  type IdentityContextValue,
  useIdentity,
} from "../../providers/identity/IdentityProvider";
import { useLocalKeyringLock } from "../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../providers/logging/LogProvider";
import { useOptionalPurchases } from "../../providers/purchases/PurchasesProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useIdentityManagerIdentityMutations } from "./actions/useIdentityManagerIdentityMutations";
import { CURRENT_SESSION_MUTATION_ID } from "./IdentityManagerConstants";
import { getIdentityState } from "./IdentityManagerIdentityState";
import { useIdentityManagerSessionList } from "./sessions/useIdentityManagerSessionList";
import { useIdentitySwitcher } from "./switcher/useIdentitySwitcher";
import { useNewIdentityBackupPrompt } from "./switcher/useNewIdentityBackupPrompt";

type DatabaseContextValue = ReturnType<typeof useDatabase>;
type LogContextValue = ReturnType<typeof useLog>;
type RegistrationResult = RegisterCurrentIdentityResult;
type SdkClient = ReturnType<typeof useTearleads>;

export function buildLogoutSession(input: {
  readonly alwaysWipesLocalData: boolean;
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient | null;
  readonly engineHost: {
    readonly getHostSnapshot: () => ReturnType<
      EngineHostContextValue["getHostSnapshot"]
    >;
  } | null;
  readonly ensureIdentityReady: (signingFingerprint: string) => Promise<void>;
  readonly tearleads: SdkClient;
}) {
  const {
    alwaysWipesLocalData,
    apiBaseUrl,
    engineClient,
    engineHost,
    ensureIdentityReady,
    tearleads,
  } = input;
  if (!engineClient && (!alwaysWipesLocalData || !engineHost)) {
    return tearleads.session;
  }
  return {
    logoutRemote: async (
      onAfterLocalLogout?: (current: () => boolean) => Promise<void>,
    ) => {
      const identitySnapshot = tearleads.identity.snapshot;
      const sameSignIn = tearleads.session.captureSignIn();
      const resolvedClient =
        engineClient ??
        (alwaysWipesLocalData
          ? await waitForEngineClientForLogout({
              engineClient: null,
              engineHost,
              ensureIdentityReady,
              tearleads,
            })
          : null);
      if (tearleads.identity.snapshot !== identitySnapshot || !sameSignIn()) {
        return false;
      }
      if (resolvedClient) {
        return logoutRemoteViaEngine(
          resolvedClient,
          tearleads,
          onAfterLocalLogout,
          undefined,
          apiBaseUrl,
          { revokeCurrentDevice: alwaysWipesLocalData },
        );
      }
      return tearleads.session.logoutRemote(onAfterLocalLogout);
    },
  };
}

async function revokeRemoteSession(
  engineClient: EngineClient | null,
  tearleads: SdkClient,
  sessionId: string,
  apiBaseUrl: string | undefined,
): Promise<boolean> {
  return engineClient
    ? revokeEngineSession(engineClient, sessionId, apiBaseUrl, tearleads)
    : tearleads.session.destroySession(sessionId);
}
interface SessionLogoutInput {
  /** A paired or recovered device's log out always destroys its local data. */
  alwaysWipesLocalData: boolean;
  apiBaseUrl: string | undefined;
  clearSessions: () => void;
  engineClient: EngineClient | null;
  engineHost: EngineHostContextValue | null;
  ensureIdentityReady: DatabaseContextValue["ensureIdentityReady"];
  log: LogContextValue["log"];
  logError: LogContextValue["logError"];
  purgeWorker: DatabaseContextValue["purgeWorker"];
  refreshSessions: () => Promise<void>;
  setSessionError: (error: string | null) => void;
  signingFingerprint: string | null;
  tearleads: SdkClient;
}

function useEndRemoteSession(input: {
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient | null;
  readonly finishMutation: () => void;
  readonly log: LogContextValue["log"];
  readonly logError: LogContextValue["logError"];
  readonly refreshSessions: () => Promise<void>;
  readonly requestCurrentSessionLogout: () => void;
  readonly scope: ReturnType<
    typeof useTearleadsRuntime
  >["state"]["domainScope"];
  readonly setMutation: (
    next: {
      scope: ReturnType<typeof useTearleadsRuntime>["state"]["domainScope"];
      id: string;
    } | null,
  ) => void;
  readonly setSessionError: (error: string | null) => void;
  readonly tearleads: SdkClient;
}) {
  const {
    apiBaseUrl,
    engineClient,
    finishMutation,
    log,
    logError,
    refreshSessions,
    requestCurrentSessionLogout,
    scope,
    setMutation,
    setSessionError,
    tearleads,
  } = input;
  return useCallback(
    async (session: UserSession) => {
      if (tearleads.domainScope !== scope) return;
      if (session.isCurrent) {
        requestCurrentSessionLogout();
        return;
      }
      setMutation({ id: session.id, scope });
      setSessionError(null);
      try {
        const destroyed = await revokeRemoteSession(
          engineClient,
          tearleads,
          session.id,
          apiBaseUrl,
        );
        if (tearleads.domainScope !== scope) return;
        if (!destroyed) {
          setSessionError("Could not revoke session.");
          return;
        }
        log("Session revoked");
        await refreshSessions();
      } catch (error: unknown) {
        if (tearleads.domainScope !== scope) return;
        logError("Failed to revoke session", error);
        setSessionError("Could not revoke session.");
      } finally {
        finishMutation();
      }
    },
    [
      apiBaseUrl,
      engineClient,
      finishMutation,
      log,
      logError,
      refreshSessions,
      requestCurrentSessionLogout,
      scope,
      setMutation,
      setSessionError,
      tearleads,
    ],
  );
}

function useIdentityManagerSessionMutations(
  input: SessionLogoutInput & {
    requestCurrentSessionLogout: () => void;
    resetPurchases?: () => Promise<void>;
  },
) {
  const {
    alwaysWipesLocalData,
    apiBaseUrl,
    clearSessions,
    engineClient,
    engineHost,
    ensureIdentityReady,
    log,
    logError,
    purgeWorker,
    resetPurchases,
    setSessionError,
    signingFingerprint,
    tearleads,
  } = input;
  const scope = useTearleadsRuntime().state.domainScope;
  const [mutation, setMutation] = useState<{
    scope: typeof scope;
    id: string;
  } | null>(null);
  const mutatingSessionId = mutation?.scope === scope ? mutation.id : null;
  const finishMutation = useCallback(
    () => setMutation((active) => (active?.scope === scope ? null : active)),
    [scope],
  );

  const logoutCurrentSession = useCallback(
    async ({ keepLocalData }: LogoutOptions = { keepLocalData: true }) => {
      if (tearleads.domainScope !== scope) return;
      setMutation({ id: CURRENT_SESSION_MUTATION_ID, scope });
      setSessionError(null);
      try {
        await runConfirmedLogout({
          getSigningFingerprint: () => tearleads.identity.signingFingerprint,
          ...resolveLogoutOptions({ keepLocalData }, alwaysWipesLocalData),
          log,
          logError,
          onAfterLocalLogout: clearSessions,
          onRemoteLogoutFailure: () =>
            setSessionError("Could not log out remote session."),
          purgeWorker,
          ...(resetPurchases ? { resetPurchases } : {}),
          session: buildLogoutSession({
            alwaysWipesLocalData,
            apiBaseUrl,
            engineClient,
            engineHost,
            ensureIdentityReady,
            tearleads,
          }),
          signingFingerprint,
        });
      } finally {
        finishMutation();
      }
    },
    [
      alwaysWipesLocalData,
      apiBaseUrl,
      clearSessions,
      engineClient,
      engineHost,
      ensureIdentityReady,
      finishMutation,
      log,
      logError,
      purgeWorker,
      resetPurchases,
      scope,
      setSessionError,
      signingFingerprint,
      tearleads,
    ],
  );

  const endSession = useEndRemoteSession({
    ...input,
    finishMutation,
    scope,
    setMutation,
  });

  return { endSession, logoutCurrentSession, mutatingSessionId };
}

/**
 * Wire the logout-confirmation dialog to the session mutations: the dialog owns
 * open state, the mutations own the actual logout, and `onConfirmLogout` bridges
 * them (closing the dialog once logout settles).
 */
function useIdentityManagerLogout(input: SessionLogoutInput) {
  const scope = useTearleadsRuntime().state.domainScope;
  const purchases = useOptionalPurchases();
  const resetPurchases = useMemo(
    () => (purchases ? () => purchases.reset() : undefined),
    [purchases],
  );
  const logoutDialog = useLogoutConfirmationDialogState(scope);
  const sessionMutations = useIdentityManagerSessionMutations({
    ...input,
    ...(resetPurchases ? { resetPurchases } : {}),
    requestCurrentSessionLogout: logoutDialog.requestLogout,
  });
  const logoutBusy =
    sessionMutations.mutatingSessionId === CURRENT_SESSION_MUTATION_ID;
  const onConfirmLogout = useCallback(
    (options: LogoutOptions) => {
      if (!logoutDialog.isOpen || input.tearleads.domainScope !== scope) return;
      void sessionMutations
        .logoutCurrentSession(options)
        .finally(() => logoutDialog.closeLogoutDialog());
    },
    [input.tearleads, logoutDialog, scope, sessionMutations],
  );

  return {
    logoutBusy,
    logoutDialog,
    logoutWipesLocalData: input.alwaysWipesLocalData,
    onConfirmLogout,
    sessionMutations,
  };
}

/** Derive the view's capability flags + identity-state label from context. */
function deriveIdentityManagerStatus(
  session: CryptoSessionContextValue,
  identity: IdentityContextValue,
) {
  return {
    canAuthenticate:
      identity.signingFingerprint !== null && !session.isAuthenticated,
    canManageSessions: session.isAuthenticated && session.authToken !== null,
    identityState: getIdentityState({
      hasIdentity: identity.signingFingerprint !== null,
      userId: session.userId,
    }),
  };
}

/**
 * Assemble every hook the Identity Manager view needs and return a flat props
 * object for the presentational layout. Kept out of the component file so the
 * view module stays presentational.
 */
/** Offers the window's Refresh item for the session list while it shows. */
function useSessionRefreshMenuItem(
  canManageSessions: boolean,
  sessionList: ReturnType<typeof useIdentityManagerSessionList>,
  mutatingSessionId: string | null,
) {
  useWindowRefreshMenuItem(
    canManageSessions
      ? {
          disabled: sessionList.loadingSessions || mutatingSessionId !== null,
          onRefresh: sessionList.refreshSessions,
          refreshing: sessionList.loadingSessions,
        }
      : null,
  );
}

function isIdentitySwitcherBusy(
  logout: ReturnType<typeof useIdentityManagerLogout>,
  identityMutations: ReturnType<typeof useIdentityManagerIdentityMutations>,
): boolean {
  return (
    logout.logoutDialog.isOpen ||
    identityMutations.isDestroyKeyPackageDialogOpen ||
    logout.logoutBusy ||
    identityMutations.identityBusy !== null
  );
}

export function useIdentityManager() {
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const tearleads = useTearleads();
  const engineHost = useOptionalEngineHost();
  const engineClient = useIdentityEngineClient();
  const session = useCryptoSession();
  const identity = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const { log, logError } = useLog();
  const registration: RegistrationResult = useRegisterCurrentIdentity();
  const { ensureIdentityReady, purgeWorker } = useDatabase();
  const { canAuthenticate, canManageSessions, identityState } =
    deriveIdentityManagerStatus(session, identity);
  const sessionList = useIdentityManagerSessionList({
    apiBaseUrl,
    canManageSessions,
    engineClient,
    logError,
    tearleads,
  });
  const clearSessions = useCallback(
    () => sessionList.setSessions([]),
    [sessionList.setSessions],
  );
  const clearSessionError = useCallback(
    () => sessionList.setSessionError(null),
    [sessionList.setSessionError],
  );
  const logout = useIdentityManagerLogout({
    alwaysWipesLocalData: holdsDeviceKeyOnly(identity),
    apiBaseUrl,
    clearSessions,
    engineClient,
    engineHost,
    ensureIdentityReady,
    log,
    logError,
    purgeWorker,
    refreshSessions: sessionList.refreshSessions,
    setSessionError: sessionList.setSessionError,
    signingFingerprint: identity.signingFingerprint,
    tearleads,
  });
  const identityMutations = useIdentityManagerIdentityMutations({
    clearSessionError,
    clearSessions,
    destroyKey: identity.destroyKey,
    hasAccountSession: session.userId !== null && !session.pendingInitialSignIn,
    logError,
    signingFingerprint: identity.signingFingerprint,
    registerCurrentIdentity: registration.registerCurrentIdentity,
  });
  const backupPrompt = useNewIdentityBackupPrompt(identity.signingFingerprint);
  const identitySwitcher = useIdentitySwitcher(
    identity,
    isIdentitySwitcherBusy(logout, identityMutations),
    backupPrompt.identityCreated,
  );
  useSessionRefreshMenuItem(
    canManageSessions,
    sessionList,
    logout.sessionMutations.mutatingSessionId,
  );

  return {
    backupPrompt,
    canAuthenticate,
    canManageSessions,
    identity,
    identityMutations,
    identityState,
    identitySwitcher,
    isDestroyKeyPackageDialogOpen:
      identityMutations.isDestroyKeyPackageDialogOpen,
    localKeyringLocked: localKeyringLock.isLocked,
    ...logout,
    registration,
    session,
    sessionList,
  };
}
