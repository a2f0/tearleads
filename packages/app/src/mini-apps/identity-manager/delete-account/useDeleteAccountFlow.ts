import type { DeleteAccountInput, EngineClient } from "@tearleads/client-sdk";
import {
  deleteAccount,
  getAccountDeletionStatus,
} from "@tearleads/client-sdk/engine-workflows";
import { type MutableRefObject, useCallback, useEffect, useRef } from "react";
import { useCryptoSession } from "../../../providers/crypto/CryptoSessionProvider";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useOptionalPurchases } from "../../../providers/purchases/PurchasesProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import {
  type DeleteAccountStore,
  describeAccountDeletionLoadError,
  getOrCreateDeleteAccountStore,
  handleConfirmDeleteError,
  handleOutcomeCheckError,
  reloadStatusAfterAliveCheck,
  runLocalAccountWipe,
  shouldLoadStatusForActiveView,
} from "./deleteAccountErrors";
import { isDeleteAccountLocked } from "./deleteAccountMachine";

function useLocalWipeExecutor(input: {
  readonly clearSessions: () => void;
  readonly store: DeleteAccountStore;
}) {
  const { clearSessions, store } = input;
  const hostConfig = useOptionalAppHostConfig();
  const identity = useIdentity();
  const purchases = useOptionalPurchases();
  const tearleads = useTearleads();
  const { log, logError } = useLog();
  const localIdentitiesRef = useRef(identity.localIdentities);
  localIdentitiesRef.current = identity.localIdentities;

  return useCallback(
    async (wipe: {
      readonly requestId: number;
      readonly signingFingerprint: string;
    }) => {
      const bgController = hostConfig?.backgroundSyncController;
      const hasOtherLiveIdentities = () => {
        const activeFp = tearleads.identity.signingFingerprint;
        return (
          localIdentitiesRef.current.some(
            (item) => item.signingFingerprint !== wipe.signingFingerprint,
          ) ||
          (activeFp !== null && activeFp !== wipe.signingFingerprint)
        );
      };
      try {
        const { warnings, wasLastIdentity } = await runLocalAccountWipe({
          clearBackgroundSyncProfile: bgController
            ? () => bgController.clearProfile()
            : undefined,
          clearNativeCache: hostConfig?.clearNativeCache,
          clearSessions,
          destroyKey: identity.destroyKey,
          hasOtherLiveIdentities,
          logError,
          purchases,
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
        logError("Local cleanup failed after account deletion", error);
        const message =
          error instanceof Error && error.message.length > 0
            ? error.message
            : "Your account was permanently deleted on the server, but local data cleanup on this device did not finish. Retry local cleanup to remove remaining keys and files.";
        store.dispatch({
          message,
          requestId: wipe.requestId,
          type: "local-cleanup-failed",
        });
      }
    },
    [
      clearSessions,
      hostConfig,
      identity.destroyKey,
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
  readonly store: DeleteAccountStore;
}) {
  const { canManageSessions, isActiveView, store } = input;
  const tearleads = useTearleads();
  const identity = useIdentity();
  const { logError } = useLog();

  const loadStatus = useCallback(
    async (pendingActionError: string | null = null) => {
      if (!canManageSessions || !identity.signingFingerprint) return;
      const requestId = store.nextRequestId();
      const entered = store.dispatch({
        pendingActionError,
        requestId,
        type: "load-started",
      });
      if (
        entered.status !== "loading-status" ||
        entered.requestId !== requestId
      )
        return;
      store.loadedFor = identity.signingFingerprint;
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
    if (!canManageSessions || !identity.signingFingerprint) {
      store.loadedFor = null;
      store.dispatch({ type: "signed-out" });
      return;
    }
    if (
      isActiveView &&
      shouldLoadStatusForActiveView(
        store.snapshot,
        store.loadedFor,
        identity.signingFingerprint,
      )
    ) {
      void loadStatus();
    }
  }, [
    canManageSessions,
    identity.signingFingerprint,
    isActiveView,
    loadStatus,
    store,
  ]);

  return loadStatus;
}

function useConfirmDeleteAccount(input: {
  readonly canManageSessionsRef: MutableRefObject<boolean>;
  readonly engineClient: EngineClient | null;
  readonly executeLocalWipe: ReturnType<typeof useLocalWipeExecutor>;
  readonly loadStatus: (pendingActionError?: string | null) => Promise<void>;
  readonly store: DeleteAccountStore;
}) {
  const {
    canManageSessionsRef,
    engineClient,
    executeLocalWipe,
    loadStatus,
    store,
  } = input;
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
          canManageSessions: canManageSessionsRef.current,
          error,
          loadStatus,
          logError,
          requestId,
          store,
        });
      }
    },
    [
      canManageSessionsRef,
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

function useUnknownOutcomeChecker(input: {
  readonly executeLocalWipe: ReturnType<typeof useLocalWipeExecutor>;
  readonly store: DeleteAccountStore;
}) {
  const { executeLocalWipe, store } = input;
  const { login } = useCryptoSession();
  const tearleads = useTearleads();
  const { logError } = useLog();

  return useCallback(async () => {
    const current = store.snapshot;
    if (
      current.status !== "outcome-unknown" ||
      current.checkingRequestId !== null
    ) {
      return;
    }
    const requestId = store.nextRequestId();
    const started = store.dispatch({
      requestId,
      type: "check-outcome-started",
    });
    if (
      started.status !== "outcome-unknown" ||
      started.checkingRequestId !== requestId
    ) {
      return;
    }
    try {
      const authenticated = await login({ addDevice: false });
      if (!authenticated) {
        store.dispatch({
          message:
            "Could not verify account status yet. Check your connection and try again.",
          requestId,
          type: "check-outcome-inconclusive",
        });
        return;
      }
      await reloadStatusAfterAliveCheck({
        logError,
        requestId,
        signingFingerprint: current.signingFingerprint,
        store,
        tearleads,
      });
    } catch (error: unknown) {
      await handleOutcomeCheckError({
        deletionStatus: current.deletionStatus,
        error,
        executeLocalWipe,
        logError,
        requestId,
        signingFingerprint: current.signingFingerprint,
        store,
      });
    }
  }, [executeLocalWipe, logError, login, store, tearleads]);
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

function defaultStartFresh(): void {
  window.location.replace("/");
}

export function useDeleteAccountFlow(options: UseDeleteAccountFlowOptions) {
  const {
    canManageSessions,
    clearSessions,
    isActiveView,
    onDismissToGeneral,
    onStartFresh = defaultStartFresh,
  } = options;
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const store = getOrCreateDeleteAccountStore(tearleads);
  const state = useTearleadsStoreSnapshot(store);
  const canManageSessionsRef = useRef(canManageSessions);
  canManageSessionsRef.current = canManageSessions;

  const loadStatus = useDeleteAccountLoader({
    canManageSessions,
    isActiveView,
    store,
  });
  const executeLocalWipe = useLocalWipeExecutor({ clearSessions, store });
  const confirmDelete = useConfirmDeleteAccount({
    canManageSessionsRef,
    engineClient,
    executeLocalWipe,
    loadStatus,
    store,
  });
  const checkOutcome = useUnknownOutcomeChecker({ executeLocalWipe, store });
  const retryLocalCleanup = useRetryLocalCleanup({ executeLocalWipe, store });

  const resetAndNavigate = useCallback(
    (navigate: () => void) => {
      store.loadedFor = null;
      store.dispatch({ type: "reset" });
      navigate();
    },
    [store],
  );

  return {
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
  };
}

export type DeleteAccountFlow = ReturnType<typeof useDeleteAccountFlow>;
