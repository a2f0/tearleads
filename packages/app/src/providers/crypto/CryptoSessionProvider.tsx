import type { EngineClient, SessionTwoFactorCode } from "@tearleads/client-sdk";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDatabase } from "../db/DatabaseProvider";
import { useOptionalEngineHost } from "../engine/EngineProvider";
import { resolveReadyEngineClientForIdentity } from "../engine/resolveReadyEngineClientForIdentity";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { useLocalKeyringLock } from "../local-keyring/LocalKeyringLockProvider";
import { useLog } from "../logging/LogProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import {
  useTearleadsExternalValue,
  useTearleadsStoreSnapshot,
} from "../sdk/useTearleadsSubscription";
import {
  type LocalCryptoSessionPersistence,
  type PersistedCryptoSessionContext,
  restorePersistedCryptoSession,
  useLocalCryptoSessionPersistence,
} from "./localCryptoSessionPersistence";
import {
  createRootBootstrapDriver,
  useBootstrapCryptoSessionContainer,
  useResetCryptoSession,
} from "./useBootstrapCryptoSessionContainer";
import {
  SignInDatabaseUnavailableError,
  useCryptoAuthActions,
} from "./useCryptoAuthActions";
import { useEngineKeyRotation } from "./useEngineKeyRotation";
import { useEngineSessionRenewal } from "./useEngineSessionRenewal";
import { useEngineSessionRoot } from "./useEngineSessionRoot";
import { useEnsureDatabaseForIdentity } from "./useEnsureDatabaseForIdentity";
import { usePersistCryptoSession } from "./usePersistCryptoSession";
import {
  type RestoreReloadDrop,
  usePrepareForRestoreReload,
} from "./usePrepareForRestoreReload";

export interface CryptoSessionContextValue {
  userId: string | null;
  organizationId: string | null;
  containerId: string | null;
  authToken: string | null;
  isAuthenticated: boolean;
  /**
   * Platform-operator flag the server reported at login. It only decides
   * whether the root console is offered; the API enforces root access itself.
   */
  isRoot: boolean;
  /**
   * True after registration committed this account before its first sign-in
   * completed, so the autopilot finishes sign-in after a reload without
   * undoing explicit logouts.
   */
  pendingInitialSignIn: boolean;
  /**
   * Whether the attempt to restore a persisted crypto session for the current
   * identity has settled — `false` while a restore is in flight, `true` once it
   * finishes (or there is no persisted session). The identity autopilot waits
   * for this before auto-registering so a returning user's restored session is
   * used instead of registering a duplicate one on every reload.
   */
  sessionRestoreSettled: boolean;
  login: () => Promise<boolean>;
  loginWithChallenge: (challengeHex: string) => Promise<boolean>;
  /** Signs in with the code an identity with two-factor on was asked for. */
  loginWithSecondFactor: (twoFactor: SessionTwoFactorCode) => Promise<boolean>;
  logout: () => void;
  /**
   * Leaves a signed-out record that keeps this identity's root
   * acknowledgements, before a backup restore reloads the app. Resolves with
   * why the record was dropped instead, or null.
   */
  prepareForRestoreReload: () => Promise<RestoreReloadDrop>;
}

const CryptoSessionContext = createContext<CryptoSessionContextValue | null>(
  null,
);

interface CryptoAuthTransitionContextValue {
  readonly acquireAuthHold: () => () => void;
  readonly authenticationInFlight: boolean;
}

const NOOP_RELEASE = () => undefined;
const NOOP_ACQUIRE_AUTH_HOLD = () => NOOP_RELEASE;

const CryptoAuthTransitionContext =
  createContext<CryptoAuthTransitionContextValue | null>(null);

function useCryptoAuthHoldState(): CryptoAuthTransitionContextValue {
  const holdCountRef = useRef(0);
  const [authenticationInFlight, setAuthenticationInFlight] = useState(false);
  const acquireAuthHold = useCallback(() => {
    holdCountRef.current += 1;
    if (holdCountRef.current === 1) {
      setAuthenticationInFlight(true);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holdCountRef.current = Math.max(0, holdCountRef.current - 1);
      if (holdCountRef.current === 0) {
        setAuthenticationInFlight(false);
      }
    };
  }, []);
  return useMemo(
    () => ({ acquireAuthHold, authenticationInFlight }),
    [acquireAuthHold, authenticationInFlight],
  );
}

export { SignInDatabaseUnavailableError };

function useRestorePersistedSession(input: {
  readonly localPersistence: LocalCryptoSessionPersistence | null;
  readonly log: (message: string) => void;
  readonly logError: (message: string, error: unknown) => void;
  readonly sessionState: PersistedCryptoSessionContext;
  readonly signingFingerprint: string | null;
  readonly tearleads: ReturnType<typeof useTearleads>;
}) {
  const {
    localPersistence,
    log,
    logError,
    sessionState: { authToken },
    signingFingerprint,
    tearleads,
  } = input;
  const [checkedFingerprint, setCheckedFingerprint] = useState<string | null>(
    null,
  );
  const inFlightFingerprint = useRef<string | null>(null);
  useEffect(() => {
    if (!signingFingerprint) {
      setCheckedFingerprint(null);
      inFlightFingerprint.current = null;
      return;
    }
    const clearInFlightFingerprint = () => {
      if (inFlightFingerprint.current === signingFingerprint) {
        inFlightFingerprint.current = null;
      }
    };
    if (authToken) {
      setCheckedFingerprint(signingFingerprint);
      clearInFlightFingerprint();
      return;
    }
    if (!localPersistence) {
      // No persisted session source: the restore attempt is trivially settled.
      setCheckedFingerprint(signingFingerprint);
      clearInFlightFingerprint();
      return;
    }
    if (
      checkedFingerprint === signingFingerprint ||
      inFlightFingerprint.current === signingFingerprint
    ) {
      return;
    }

    let cancelled = false;
    inFlightFingerprint.current = signingFingerprint;
    const sameSignIn = tearleads.session.captureSignIn("restore");
    void restorePersistedCryptoSession({
      isCurrent: () =>
        !cancelled &&
        sameSignIn() &&
        tearleads.identity.signingFingerprint === signingFingerprint,
      localPersistence,
      signingFingerprint,
    })
      .then((persistedSession) => {
        if (
          cancelled ||
          tearleads.session.authToken !== authToken ||
          tearleads.identity.signingFingerprint !== signingFingerprint
        ) {
          clearInFlightFingerprint();
          return;
        }
        clearInFlightFingerprint();
        // Apply the restored session before marking the restore settled so a
        // consumer reacting to `sessionRestoreSettled` already sees the restored
        // userId (and does not, e.g., auto-register over a live session).
        if (persistedSession && sameSignIn()) {
          tearleads.session.setContext(persistedSession);
          log("Restored persisted crypto session");
        }
        setCheckedFingerprint(signingFingerprint);
      })
      .catch((error: unknown) => {
        if (cancelled) {
          clearInFlightFingerprint();
          return;
        }
        clearInFlightFingerprint();
        setCheckedFingerprint(signingFingerprint);
        logError("Failed to restore persisted crypto session", error);
      });

    return () => {
      cancelled = true;
    };
  }, [
    authToken,
    checkedFingerprint,
    localPersistence,
    log,
    logError,
    signingFingerprint,
    tearleads,
  ]);

  return checkedFingerprint;
}

function useSdkBackedCryptoSessionState(
  tearleads: ReturnType<typeof useTearleads>,
) {
  const snapshot = useTearleadsStoreSnapshot(tearleads.session);
  // Acknowledgment is derived from the SDK's fingerprint binding, not stored in
  // the snapshot, so it is read through the same subscription.
  const userIdAcknowledged = useTearleadsExternalValue(
    tearleads.session.subscribe,
    () => tearleads.session.userIdAcknowledged,
  );
  const needsLocalRoot = useTearleadsExternalValue(
    tearleads.session.subscribe,
    () => tearleads.session.needsLocalRoot,
  );
  const resetSession = useCallback(() => {
    tearleads.session.setContext({
      authToken: null,
      containerId: null,
      defaultOrganizationId: null,
      isAuthenticated: false,
      isRoot: false,
      localRoot: null,
      organizationId: null,
      pendingInitialSignIn: false,
      twoFactorDeviceToken: null,
      userId: null,
    });
  }, [tearleads]);

  return {
    authToken: snapshot.authToken,
    containerId: snapshot.containerId,
    defaultOrganizationId: snapshot.defaultOrganizationId,
    isAuthenticated: snapshot.isAuthenticated,
    isRoot: snapshot.isRoot,
    organizationId: snapshot.organizationId,
    pendingInitialSignIn: snapshot.pendingInitialSignIn,
    rootAcknowledgments: snapshot.rootAcknowledgments,
    resetSession,
    twoFactorDeviceToken: snapshot.twoFactorDeviceToken,
    userId: snapshot.userId,
    userIdAcknowledged,
    needsLocalRoot,
  };
}

function useCryptoSessionContextValue(
  sessionState: ReturnType<typeof useSdkBackedCryptoSessionState>,
  sessionRestoreSettled: boolean,
  actions: ReturnType<typeof useCryptoAuthActions>,
  prepareForRestoreReload: () => Promise<RestoreReloadDrop>,
) {
  const { login, loginWithChallenge, loginWithSecondFactor, logout } = actions;
  return useMemo<CryptoSessionContextValue>(
    () => ({
      authToken: sessionState.authToken,
      containerId: sessionState.containerId,
      isAuthenticated: sessionState.isAuthenticated,
      isRoot: sessionState.isRoot,
      login,
      loginWithChallenge,
      loginWithSecondFactor,
      logout,
      prepareForRestoreReload,
      organizationId: sessionState.organizationId,
      pendingInitialSignIn: sessionState.pendingInitialSignIn,
      sessionRestoreSettled,
      userId: sessionState.userId,
    }),
    [
      login,
      loginWithChallenge,
      loginWithSecondFactor,
      logout,
      prepareForRestoreReload,
      sessionRestoreSettled,
      sessionState.authToken,
      sessionState.containerId,
      sessionState.isAuthenticated,
      sessionState.isRoot,
      sessionState.organizationId,
      sessionState.pendingInitialSignIn,
      sessionState.userId,
    ],
  );
}

function useCryptoSessionPersistenceAndBootstrap(input: {
  readonly dbClient: ReturnType<typeof useDatabase>["client"];
  readonly dbStatus: ReturnType<typeof useDatabase>["status"];
  readonly engineClient: EngineClient | null;
  readonly ensureIdentityDatabaseReady: ReturnType<
    typeof useDatabase
  >["ensureIdentityReady"];
  readonly localIdentities: ReturnType<typeof useIdentity>["localIdentities"];
  readonly localSessionPersistence: ReturnType<
    typeof useLocalCryptoSessionPersistence
  >;
  readonly log: ReturnType<typeof useLog>["log"];
  readonly logError: ReturnType<typeof useLog>["logError"];
  readonly rootBootstrap: ReturnType<typeof createRootBootstrapDriver>;
  readonly sessionState: ReturnType<typeof useSdkBackedCryptoSessionState>;
  readonly signingFingerprint: string | null;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): boolean {
  useResetCryptoSession(
    input.rootBootstrap,
    input.signingFingerprint,
    input.sessionState.resetSession,
  );
  useEnsureDatabaseForIdentity(
    input.signingFingerprint,
    input.dbStatus,
    input.ensureIdentityDatabaseReady,
    input.logError,
  );
  const checkedFingerprint = useRestorePersistedSession({
    localPersistence: input.localSessionPersistence,
    log: input.log,
    logError: input.logError,
    sessionState: input.sessionState,
    signingFingerprint: input.signingFingerprint,
    tearleads: input.tearleads,
  });
  const restoreSettled = checkedFingerprint === input.signingFingerprint;
  useBootstrapCryptoSessionContainer(
    input.rootBootstrap,
    input.tearleads,
    // The engine cannot name the root of a user it does not know yet, so a
    // session that is still being read must not count as having none.
    input.engineClient
      ? restoreSettled && input.sessionState.needsLocalRoot
      : input.sessionState.containerId === null,
    input.signingFingerprint,
    input.dbStatus,
    input.dbClient,
    input.logError,
    input.engineClient,
  );
  usePersistCryptoSession({
    checkedFingerprint,
    identityStored: input.localIdentities.some(
      (identity) => identity.signingFingerprint === input.signingFingerprint,
    ),
    localPersistence: input.localSessionPersistence,
    logError: input.logError,
    sessionState: input.sessionState,
    signingFingerprint: input.signingFingerprint,
  });
  return restoreSettled;
}

export function CryptoSessionProvider({ children }: PropsWithChildren) {
  const tearleads = useTearleads();
  const { log, logError } = useLog();
  const hostConfig = useAppHostConfig();
  const engineHost = useOptionalEngineHost();
  const {
    client: dbClient,
    ensureIdentityReady: ensureIdentityDatabaseReady,
    status: dbStatus,
  } = useDatabase();
  const { localIdentities, signingFingerprint } = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const [rootBootstrap] = useState(createRootBootstrapDriver);
  const sessionState = useSdkBackedCryptoSessionState(tearleads);
  const localSessionPersistence = useLocalCryptoSessionPersistence({
    createLocalKeyring: localKeyringLock.createLocalKeyring,
    namespace: localKeyringLock.isLocked
      ? null
      : (hostConfig.localIdentityNamespace ?? null),
    signingFingerprint,
  });

  const activeEngineClient = resolveReadyEngineClientForIdentity(
    engineHost
      ? {
          engineState: engineHost.state,
          lifecycle: engineHost.lifecycleSnapshot,
        }
      : null,
    signingFingerprint,
  );
  useEngineSessionRenewal(activeEngineClient, hostConfig.apiBaseUrl);
  useEngineSessionRoot(activeEngineClient, hostConfig.apiBaseUrl);
  useEngineKeyRotation(activeEngineClient, hostConfig.apiBaseUrl);

  const sessionRestoreSettled = useCryptoSessionPersistenceAndBootstrap({
    dbClient,
    dbStatus,
    engineClient: activeEngineClient,
    ensureIdentityDatabaseReady,
    localIdentities,
    localSessionPersistence,
    log,
    logError,
    rootBootstrap,
    sessionState,
    signingFingerprint,
    tearleads,
  });
  const authTransition = useCryptoAuthHoldState();
  const actions = useCryptoAuthActions(
    tearleads,
    ensureIdentityDatabaseReady,
    engineHost,
    hostConfig.apiBaseUrl,
    authTransition.acquireAuthHold,
  );
  const prepareForRestoreReload = usePrepareForRestoreReload({
    localPersistence: localSessionPersistence,
    restoreSettled: sessionRestoreSettled,
    sessionState,
    signingFingerprint,
  });
  const contextValue = useCryptoSessionContextValue(
    sessionState,
    sessionRestoreSettled,
    actions,
    prepareForRestoreReload,
  );

  return (
    <CryptoAuthTransitionContext.Provider value={authTransition}>
      <CryptoSessionContext.Provider value={contextValue}>
        {children}
      </CryptoSessionContext.Provider>
    </CryptoAuthTransitionContext.Provider>
  );
}

/** Display preferences can render before a pane provides a session. */
export function useIsRootSession(): boolean {
  return useContext(CryptoSessionContext)?.isRoot ?? false;
}

/**
 * Returns whether an interactive authentication or recovery-restore sign-in is
 * currently in flight under `CryptoSessionProvider`, or `false` outside one.
 */
export function useOptionalCryptoAuthenticationInFlight(): boolean {
  return (
    useContext(CryptoAuthTransitionContext)?.authenticationInFlight ?? false
  );
}

/**
 * Returns a hold-acquisition callback that keeps `authenticationInFlight` true
 * across multi-step restore + login sequences, or a no-op outside the provider.
 */
export function useOptionalCryptoAuthHold(): () => () => void {
  return (
    useContext(CryptoAuthTransitionContext)?.acquireAuthHold ??
    NOOP_ACQUIRE_AUTH_HOLD
  );
}

export function useCryptoSession(): CryptoSessionContextValue {
  const context = useContext(CryptoSessionContext);
  if (!context) {
    throw new Error(
      "useCryptoSession must be used within a CryptoSessionProvider.",
    );
  }
  return context;
}
