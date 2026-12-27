import type { DeleteAccountInput, EngineClient } from "@tearleads/client-sdk";
import {
  deleteAccount,
  getAccountDeletionStatus,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useRef } from "react";
import { useCryptoSession } from "../../../providers/crypto/CryptoSessionProvider";
import { requestDeviceReset } from "../../../providers/device-reset/deviceReset";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { hasOtherLocalIdentityNamespaceRegistries } from "../../../providers/identity/localIdentityPersistence";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useOptionalPurchases } from "../../../providers/purchases/PurchasesProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import {
  describeAccountDeletionLoadError,
  handleConfirmDeleteError,
  handleOutcomeCheckError,
  reloadStatusAfterAliveCheck,
} from "./deleteAccountErrors";
import {
  type DeleteAccountState,
  isDeleteAccountLocked,
  shouldLoadDeleteAccountStatus,
} from "./deleteAccountMachine";
import {
  beginOutcomeCheck,
  clearAppKeyringSessions,
  type DeleteAccountStore,
  dispatchLocalWipeFailure,
  getOrCreateDeleteAccountStore,
  isConfirmedLastIdentity,
  markOutcomeInconclusive,
  runLocalAccountWipe,
} from "./deleteAccountRuntime";

function useLocalWipeExecutor(input: {
  readonly clearSessions: () => void;
  readonly store: DeleteAccountStore;
}) {
  const { clearSessions, store } = input;
  const hostConfig = useOptionalAppHostConfig();
  const identity = useIdentity();
  const localKeyringLock = useLocalKeyringLock();
  const purchases = useOptionalPurchases();
  const tearleads = useTearleads();
  const { log, logError } = useLog();
  const liveRegistry = {
    identities: identity.localIdentities,
    restoreSettled: identity.localIdentityRestoreSettled,
  };
  const liveRegistryRef = useRef(liveRegistry);
  liveRegistryRef.current = liveRegistry;

  return useCallback(
    async (wipe: {
      readonly requestId: number;
      readonly signingFingerprint: string;
    }) => {
      const bgController = hostConfig?.backgroundSyncController;
      const isKeyringLocked = localKeyringLock.isLockedNow;
      const activeFpBeforeWipe = tearleads.identity.signingFingerprint;
      try {
        const { warnings, wasLastIdentity } = await runLocalAccountWipe({
          canConfirmLastIdentity: (remainingFromPersistence) =>
            isConfirmedLastIdentity(
              wipe.signingFingerprint,
              tearleads.identity.signingFingerprint,
              remainingFromPersistence ?? liveRegistryRef.current.identities,
              liveRegistryRef.current.restoreSettled &&
                !isKeyringLocked() &&
                !hasOtherLocalIdentityNamespaceRegistries(
                  hostConfig?.localIdentityNamespace ?? null,
                ),
            ),
          clearAllKeyringSessions: () =>
            clearAppKeyringSessions({
              createLocalKeyring: localKeyringLock.createLocalKeyring,
              localIdentityNamespace:
                hostConfig?.localIdentityNamespace ?? null,
            }),
          clearBackgroundSyncProfile: bgController
            ? () => bgController.clearProfile()
            : undefined,
          clearNativeCache: hostConfig?.clearNativeCache,
          clearSessions,
          destroyKey: identity.destroyKey,
          isKeyringLocked,
          logError,
          purchases,
          requirePersistenceRemovalForLastIdentity: Boolean(
            hostConfig?.localIdentityNamespace,
          ),
          shouldResetPurchases:
            activeFpBeforeWipe === null ||
            activeFpBeforeWipe === wipe.signingFingerprint,
          signingFingerprint: wipe.signingFingerprint,
        });
        log("Account deleted and local data wiped");
        store.dispatch({
          requestId: wipe.requestId,
          type: "local-cleanup-succeeded",
          warnings,
          wasLastIdentity,
        });
      } catch (error: unknown) {
        dispatchLocalWipeFailure(store, wipe.requestId, error, logError);
      }
    },
    [
      clearSessions,
      hostConfig,
      identity.destroyKey,
      localKeyringLock,
      log,
      logError,
      purchases,
      store,
      tearleads,
    ],
  );
}

function useDeleteAccountLoader(input: {
  readonly canManageSessions: boolean;
  readonly isActiveView: boolean;
  readonly state: DeleteAccountState;
  readonly store: DeleteAccountStore;
}) {
  const { canManageSessions, isActiveView, state, store } = input;
  const tearleads = useTearleads();
  const identity = useIdentity();
  const { logError } = useLog();

  const loadStatus = useCallback(
    async (pendingActionError: string | null = null) => {
      const fingerprint = identity.signingFingerprint;
      if (!canManageSessions || !fingerprint) return;
      const requestId = store.nextRequestId();
      const entered = store.dispatch({
        pendingActionError,
        requestId,
        signingFingerprint: fingerprint,
        type: "load-started",
      });
      if (
        entered.status !== "loading-status" ||
        entered.requestId !== requestId
      )
        return;
      try {
        const deletionStatus = await getAccountDeletionStatus(tearleads);
        store.dispatch({ deletionStatus, requestId, type: "load-succeeded" });
      } catch (error: unknown) {
        logError("Failed to load account deletion status", error);
        store.dispatch({
          message: describeAccountDeletionLoadError(error),
          requestId,
          type: "load-failed",
        });
      }
    },
    [
      canManageSessions,
      identity.signingFingerprint,
      logError,
      store,
      tearleads,
    ],
  );

  useEffect(() => {
    if (!isActiveView) return;
    return store.acquireActiveView();
  }, [isActiveView, store]);

  useEffect(() => {
    const fingerprint = identity.signingFingerprint;
    if (!canManageSessions || !fingerprint) {
      store.dispatch({ signingFingerprint: fingerprint, type: "signed-out" });
      return;
    }
    store.dispatch({ type: "signed-in" });
    if (isActiveView && shouldLoadDeleteAccountStatus(state, fingerprint)) {
      void loadStatus();
    }
  }, [
    canManageSessions,
    identity.signingFingerprint,
    isActiveView,
    loadStatus,
    state,
    store,
  ]);

  return loadStatus;
}

function useConfirmDeleteAccount(input: {
  readonly engineClient: EngineClient | null;
  readonly executeLocalWipe: ReturnType<typeof useLocalWipeExecutor>;
  readonly loadStatus: (pendingActionError?: string | null) => Promise<void>;
  readonly store: DeleteAccountStore;
}) {
  const { engineClient, executeLocalWipe, loadStatus, store } = input;
  const tearleads = useTearleads();
  const identity = useIdentity();
  const { logError } = useLog();

  return useCallback(
    async (deleteInput: DeleteAccountInput) => {
      const signingFingerprint =
        identity.signingFingerprint ?? tearleads.identity.signingFingerprint;
      if (!signingFingerprint) return;
      const requestId = store.nextRequestId();
      const entered = store.dispatch({
        requestId,
        signingFingerprint,
        type: "delete-started",
      });
      if (entered.status !== "deleting" || entered.requestId !== requestId)
        return;

      try {
        const result = await deleteAccount(tearleads, deleteInput, {
          client: engineClient ?? undefined,
        });
        const cleaning = store.dispatch({
          requestId,
          result,
          type: "delete-succeeded",
        });
        if (cleaning.status === "cleaning-local") {
          await executeLocalWipe({ requestId, signingFingerprint });
        }
      } catch (error: unknown) {
        handleConfirmDeleteError({
          error,
          loadStatus,
          logError,
          requestId,
          store,
        });
      }
    },
    [
      engineClient,
      executeLocalWipe,
      identity.signingFingerprint,
      loadStatus,
      logError,
      store,
      tearleads,
    ],
  );
}

const IDENTITY_CHANGED_OUTCOME_MESSAGE =
  "Switch back to the account being deleted to verify its deletion status.";

function useUnknownOutcomeChecker(input: {
  readonly executeLocalWipe: ReturnType<typeof useLocalWipeExecutor>;
  readonly store: DeleteAccountStore;
}) {
  const { executeLocalWipe, store } = input;
  const { login } = useCryptoSession();
  const identity = useIdentity();
  const tearleads = useTearleads();
  const { logError } = useLog();

  return useCallback(async () => {
    if (identity.identityTransitionInFlight) return;
    const started = beginOutcomeCheck(store);
    if (!started) return;
    const { current, requestId } = started;
    const abortIfTargetChanged = () => {
      if (
        tearleads.identity.signingFingerprint === current.signingFingerprint
      ) {
        return false;
      }
      markOutcomeInconclusive(
        store,
        requestId,
        IDENTITY_CHANGED_OUTCOME_MESSAGE,
      );
      return true;
    };
    if (abortIfTargetChanged()) return;
    try {
      const authenticated = await login({ addDevice: false });
      if (abortIfTargetChanged()) return;
      if (!authenticated) {
        markOutcomeInconclusive(
          store,
          requestId,
          "Could not verify account status yet. Check your connection and try again.",
        );
        return;
      }
      await reloadStatusAfterAliveCheck({
        logError,
        message: "Your account was not deleted. Review details and try again.",
        requestId,
        store,
        tearleads,
      });
    } catch (error: unknown) {
      if (abortIfTargetChanged()) return;
      await handleOutcomeCheckError({
        error,
        executeLocalWipe,
        logError,
        requestId,
        signingFingerprint: current.signingFingerprint,
        store,
        tearleads,
      });
    }
  }, [
    executeLocalWipe,
    identity.identityTransitionInFlight,
    logError,
    login,
    store,
    tearleads,
  ]);
}

function useRetryLocalCleanup(input: {
  readonly executeLocalWipe: ReturnType<typeof useLocalWipeExecutor>;
  readonly store: DeleteAccountStore;
}) {
  const { executeLocalWipe, store } = input;
  return useCallback(() => {
    const current = store.snapshot;
    if (current.status !== "local-cleanup-failed") return;
    const requestId = store.nextRequestId();
    const entered = store.dispatch({ requestId, type: "retry-local-cleanup" });
    if (entered.status === "cleaning-local") {
      void executeLocalWipe({
        requestId,
        signingFingerprint: current.signingFingerprint,
      });
    }
  }, [executeLocalWipe, store]);
}

export interface UseDeleteAccountFlowOptions {
  readonly canManageSessions: boolean;
  readonly clearSessions: () => void;
  readonly isActiveView: boolean;
  readonly onDismissToGeneral: () => void;
  readonly onStartFresh?: (() => void) | undefined;
}

function useStartFreshAction(input: {
  readonly onDismissToGeneral: () => void;
  readonly onStartFresh: () => void;
  readonly store: DeleteAccountStore;
}) {
  const { onDismissToGeneral, onStartFresh, store } = input;
  const identity = useIdentity();
  const tearleads = useTearleads();
  return useCallback(() => {
    const current = store.snapshot;
    if (current.status !== "deleted" || !current.wasLastIdentity) return;
    // Pass null to reject if ANY persisted namespace registry exists on this
    // origin — including one written in the current namespace by another tab
    // after deletion removed the old key.
    if (
      tearleads.identity.signingFingerprint !== null ||
      identity.localIdentities.length > 0 ||
      hasOtherLocalIdentityNamespaceRegistries(null)
    ) {
      store.dispatch({ type: "reset" });
      onDismissToGeneral();
      return;
    }
    try {
      onStartFresh();
      store.dispatch({ type: "reset" });
    } catch {
      store.dispatch({
        message: "Could not start the reset: storage is unavailable.",
        type: "start-fresh-failed",
      });
    }
  }, [
    identity.localIdentities.length,
    onDismissToGeneral,
    onStartFresh,
    store,
    tearleads,
  ]);
}

const defaultStartFresh = () => requestDeviceReset();

export function useDeleteAccountFlow(options: UseDeleteAccountFlowOptions) {
  const {
    canManageSessions,
    clearSessions,
    isActiveView,
    onDismissToGeneral,
    onStartFresh = defaultStartFresh,
  } = options;
  const tearleads = useTearleads();
  const identity = useIdentity();
  const engineClient = useIdentityEngineClient();
  const store = getOrCreateDeleteAccountStore(tearleads);
  const state = useTearleadsStoreSnapshot(store);

  const loadStatus = useDeleteAccountLoader({
    canManageSessions,
    isActiveView,
    state,
    store,
  });
  const executeLocalWipe = useLocalWipeExecutor({ clearSessions, store });
  const confirmDelete = useConfirmDeleteAccount({
    engineClient,
    executeLocalWipe,
    loadStatus,
    store,
  });
  const checkOutcome = useUnknownOutcomeChecker({ executeLocalWipe, store });
  const retryLocalCleanup = useRetryLocalCleanup({ executeLocalWipe, store });
  const startFresh = useStartFreshAction({
    onDismissToGeneral,
    onStartFresh,
    store,
  });
  const switchToTargetIdentity = useCallback(async () => {
    const current = store.snapshot;
    if (current.status !== "outcome-unknown") return;
    const switched = await identity.switchIdentity(current.signingFingerprint, {
      allowDuringAccountDeletion: true,
    });
    if (!switched) {
      store.dispatch({
        message:
          "Could not switch back to the account being deleted. Try again or reload the app.",
        type: "switch-target-failed",
      });
    }
  }, [identity, store]);
  const dismissToGeneral = useCallback(() => {
    store.dispatch({ type: "reset" });
    onDismissToGeneral();
  }, [onDismissToGeneral, store]);

  const outcomeTargetMismatch =
    state.status === "outcome-unknown" &&
    identity.signingFingerprint !== state.signingFingerprint;
  const canSwitchBackToTarget =
    outcomeTargetMismatch &&
    identity.localIdentities.some(
      (item) => item.signingFingerprint === state.signingFingerprint,
    );

  return {
    canSwitchBackToTarget,
    checkOutcome,
    closeConfirmation: useCallback(
      () => store.dispatch({ type: "close-confirmation" }),
      [store],
    ),
    confirmDelete,
    dismissToGeneral,
    locked: isDeleteAccountLocked(state),
    openConfirmation: useCallback(
      () => store.dispatch({ type: "open-confirmation" }),
      [store],
    ),
    outcomeTargetMismatch,
    refreshStatus: useCallback(() => loadStatus(), [loadStatus]),
    retryLocalCleanup,
    setNativeAcknowledgement: useCallback(
      (acknowledged: boolean) =>
        store.dispatch({ acknowledged, type: "toggle-native-acknowledgement" }),
      [store],
    ),
    startFresh,
    state,
    switchToTargetIdentity,
  };
}

export type DeleteAccountFlow = ReturnType<typeof useDeleteAccountFlow>;
