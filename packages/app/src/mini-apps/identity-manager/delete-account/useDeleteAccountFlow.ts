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
import type { LocalIdentitySummary } from "../../../providers/identity/localIdentityRegistry";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useOptionalPurchases } from "../../../providers/purchases/PurchasesProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import {
  clearAppKeyringSessions,
  type DeleteAccountStore,
  describeAccountDeletionLoadError,
  getOrCreateDeleteAccountStore,
  handleConfirmDeleteError,
  handleOutcomeCheckError,
  reloadStatusAfterAliveCheck,
  runLocalAccountWipe,
} from "./deleteAccountErrors";
import {
  type DeleteAccountState,
  isDeleteAccountLocked,
  shouldLoadDeleteAccountStatus,
} from "./deleteAccountMachine";

const LOCAL_CLEANUP_FALLBACK_ERROR =
  "Your account was permanently deleted on the server, but local data cleanup on this device did not finish. Retry local cleanup to remove remaining keys and files.";

function isConfirmedLastIdentity(
  wipedFingerprint: string,
  activeFingerprint: string | null,
  identities: readonly LocalIdentitySummary[],
  settledAndUnlocked: boolean,
): boolean {
  return (
    settledAndUnlocked &&
    (activeFingerprint === null || activeFingerprint === wipedFingerprint) &&
    !identities.some((item) => item.signingFingerprint !== wipedFingerprint)
  );
}

function dispatchLocalWipeFailure(
  store: DeleteAccountStore,
  requestId: number,
  error: unknown,
  logError: (message: string, error: unknown) => void,
): void {
  logError("Local cleanup failed after account deletion", error);
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : LOCAL_CLEANUP_FALLBACK_ERROR;
  store.dispatch({ message, requestId, type: "local-cleanup-failed" });
}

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
    keyringLocked: localKeyringLock.isLocked,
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
      const isKeyringLocked = () =>
        localKeyringLock.isLockedNow?.() ??
        liveRegistryRef.current.keyringLocked;
      const activeFpBeforeWipe = tearleads.identity.signingFingerprint;
      try {
        const { warnings, wasLastIdentity } = await runLocalAccountWipe({
          canConfirmLastIdentity: (remainingFromPersistence) =>
            isConfirmedLastIdentity(
              wipe.signingFingerprint,
              tearleads.identity.signingFingerprint,
              remainingFromPersistence ?? liveRegistryRef.current.identities,
              liveRegistryRef.current.restoreSettled && !isKeyringLocked(),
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
    const fingerprint = identity.signingFingerprint;
    if (!canManageSessions || !fingerprint) {
      store.dispatch({ signingFingerprint: fingerprint, type: "signed-out" });
      return;
    }
    store.dispatch({ type: "signed-in" });
    if (!isActiveView) {
      store.dispatch({ type: "view-hidden" });
      return;
    }
    if (shouldLoadDeleteAccountStatus(state, fingerprint)) void loadStatus();
  }, [
    canManageSessions,
    identity.signingFingerprint,
    isActiveView,
    loadStatus,
    state,
    store,
  ]);

  useEffect(() => () => void store.dispatch({ type: "view-hidden" }), [store]);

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

function markOutcomeInconclusive(
  store: DeleteAccountStore,
  requestId: number,
  message: string,
): void {
  store.dispatch({ message, requestId, type: "check-outcome-inconclusive" });
}

function beginOutcomeCheck(store: DeleteAccountStore) {
  const current = store.snapshot;
  if (
    current.status !== "outcome-unknown" ||
    current.checkingRequestId !== null
  )
    return null;
  const requestId = store.nextRequestId();
  const started = store.dispatch({ requestId, type: "check-outcome-started" });
  return started.status === "outcome-unknown" &&
    started.checkingRequestId === requestId
    ? { current, requestId }
    : null;
}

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
  const switchToTargetIdentity = useCallback(async () => {
    const current = store.snapshot;
    if (current.status !== "outcome-unknown") return;
    await identity.switchIdentity(current.signingFingerprint, {
      allowDuringAccountDeletion: true,
    });
  }, [identity, store]);

  const resetAndNavigate = useCallback(
    (navigate: () => void) => {
      store.dispatch({ type: "reset" });
      navigate();
    },
    [store],
  );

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
    dismissToGeneral: useCallback(
      () => resetAndNavigate(onDismissToGeneral),
      [onDismissToGeneral, resetAndNavigate],
    ),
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
    startFresh: useCallback(
      () => resetAndNavigate(onStartFresh),
      [onStartFresh, resetAndNavigate],
    ),
    state,
    switchToTargetIdentity,
  };
}

export type DeleteAccountFlow = ReturnType<typeof useDeleteAccountFlow>;
