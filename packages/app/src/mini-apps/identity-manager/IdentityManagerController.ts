import type { EngineClient, UserSession } from "@tearleads/client-sdk";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import {
  listEngineSessions,
  logoutRemoteViaEngine,
  revokeEngineSession,
} from "../../providers/engine/engineAuthActions";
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
import { useIdentitySwitcher } from "./switcher/useIdentitySwitcher";
import { useNewIdentityBackupPrompt } from "./switcher/useNewIdentityBackupPrompt";

type DatabaseContextValue = ReturnType<typeof useDatabase>;
type LogContextValue = ReturnType<typeof useLog>;
type RegistrationResult = RegisterCurrentIdentityResult;
type SdkClient = ReturnType<typeof useTearleads>;

function useIdentityManagerSessionList({
  canManageSessions,
  engineClient,
  logError,
  tearleads,
}: {
  canManageSessions: boolean;
  engineClient: EngineClient | null;
  logError: LogContextValue["logError"];
  tearleads: SdkClient;
}) {
  const scope = useTearleadsRuntime().state.domainScope;
  const [list, setList] = useState<{
    scope: typeof scope;
    rows: UserSession[];
  }>({ scope, rows: [] });
  const setSessions = useCallback(
    (rows: UserSession[]) => {
      if (tearleads.domainScope === scope) setList({ scope, rows });
    },
    [scope, tearleads],
  );
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const refreshSessions = useCallback(async () => {
    if (scope !== tearleads.domainScope) return;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const current = () =>
      requestIdRef.current === requestId && scope === tearleads.domainScope;

    if (!canManageSessions) {
      setSessions([]);
      setSessionError(null);
      setLoadingSessions(false);
      return;
    }

    setLoadingSessions(true);
    setSessionError(null);
    try {
      const nextSessions = await fetchActiveSessions(engineClient, tearleads);
      if (current()) {
        setSessions(nextSessions);
      }
    } catch (error: unknown) {
      if (current()) {
        logError("Failed to load sessions", error);
        setSessionError("Could not load active sessions.");
      }
    } finally {
      if (current()) {
        setLoadingSessions(false);
      }
    }
  }, [
    canManageSessions,
    engineClient,
    logError,
    scope,
    setSessions,
    tearleads,
  ]);

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  return {
    loadingSessions,
    refreshSessions,
    sessionError,
    sessions: list.scope === scope ? list.rows : [],
    setSessionError,
    setSessions,
  };
}

async function fetchActiveSessions(
  engineClient: EngineClient | null,
  tearleads: SdkClient,
): Promise<UserSession[]> {
  return engineClient
    ? listEngineSessions(engineClient)
    : tearleads.session.listSessions();
}

function buildLogoutSession(
  engineClient: EngineClient | null,
  tearleads: SdkClient,
) {
  return engineClient
    ? {
        logoutRemote: (
          onAfterLocalLogout?: (current: () => boolean) => Promise<void>,
        ) => logoutRemoteViaEngine(engineClient, tearleads, onAfterLocalLogout),
      }
    : tearleads.session;
}

async function revokeRemoteSession(
  engineClient: EngineClient | null,
  tearleads: SdkClient,
  sessionId: string,
): Promise<boolean> {
  return engineClient
    ? revokeEngineSession(engineClient, sessionId)
    : tearleads.session.destroySession(sessionId);
}
interface SessionLogoutInput {
  /** A paired or recovered device's log out always destroys its local data. */
  alwaysWipesLocalData: boolean;
  clearSessions: () => void;
  engineClient: EngineClient | null;
  log: LogContextValue["log"];
  logError: LogContextValue["logError"];
  purgeWorker: DatabaseContextValue["purgeWorker"];
  refreshSessions: () => Promise<void>;
  setSessionError: (error: string | null) => void;
  signingFingerprint: string | null;
  tearleads: SdkClient;
}

function useEndRemoteSession(input: {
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
    clearSessions,
    engineClient,
    log,
    logError,
    purgeWorker,
    refreshSessions,
    requestCurrentSessionLogout,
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
          session: buildLogoutSession(engineClient, tearleads),
          signingFingerprint,
        });
      } finally {
        finishMutation();
      }
    },
    [
      alwaysWipesLocalData,
      clearSessions,
      engineClient,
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
  });

  return { endSession, logoutCurrentSession, mutatingSessionId };
}

/**
 * Wire the logout-confirmation dialog to the session mutations: the dialog owns
 * open state, the mutations own the actual logout, and `onConfirmLogout` bridges
 * them (closing the dialog once logout settles).
 */
function useIdentityManagerLogout(input: SessionLogoutInput) {
  const scope = input.tearleads.domainScope;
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

export function useIdentityManager() {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const session = useCryptoSession();
  const identity = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const { log, logError } = useLog();
  const registration: RegistrationResult = useRegisterCurrentIdentity();
  const { purgeWorker } = useDatabase();
  const { canAuthenticate, canManageSessions, identityState } =
    deriveIdentityManagerStatus(session, identity);
  const sessionList = useIdentityManagerSessionList({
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
    clearSessions,
    engineClient,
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
  const switcherBusy =
    logout.logoutDialog.isOpen ||
    identityMutations.isDestroyKeyPackageDialogOpen ||
    logout.logoutBusy ||
    identityMutations.identityBusy !== null;
  const backupPrompt = useNewIdentityBackupPrompt(identity.signingFingerprint);
  const identitySwitcher = useIdentitySwitcher(
    identity,
    switcherBusy,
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
