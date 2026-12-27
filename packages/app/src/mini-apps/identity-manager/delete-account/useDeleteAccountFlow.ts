import type {
  AccountDeletionStatus,
  DeleteAccountInput,
  EngineClient,
} from "@tearleads/client-sdk";
import {
  deleteAccount,
  getAccountDeletionStatus,
} from "@tearleads/client-sdk/engine-workflows";
import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useOptionalPurchases } from "../../../providers/purchases/PurchasesProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import {
  classifyAccountDeletionError,
  describeAccountDeletionLoadError,
  isSafeHttpsUrl,
  loadNativeManagementUrl,
  resolveNativeSubscriptionManagementFallbackUrl,
  runLocalAccountWipe,
} from "./deleteAccountErrors";
import {
  type DeleteAccountEvent,
  type DeleteAccountState,
  INITIAL_DELETE_ACCOUNT_STATE,
  isDeleteAccountBusy,
  transitionDeleteAccount,
} from "./deleteAccountMachine";

function useNativeSubscriptionManagement(input: {
  readonly engineClient: EngineClient | null;
  readonly loadStatus: () => Promise<void>;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly readyDeletionStatus: AccountDeletionStatus | null;
}) {
  const { engineClient, loadStatus, mountedRef, readyDeletionStatus } = input;
  const tearleads = useTearleads();
  const hostConfig = useOptionalAppHostConfig();
  const { logError } = useLog();
  const [managementUrl, setManagementUrl] = useState<string | null>(null);
  const [managementError, setManagementError] = useState<string | null>(null);

  useEffect(() => {
    if (!readyDeletionStatus?.personalBilling.hasActiveNativeSubscription) {
      setManagementUrl(null);
      setManagementError(null);
      return;
    }
    let cancelled = false;
    setManagementUrl(resolveNativeSubscriptionManagementFallbackUrl());
    void loadNativeManagementUrl({
      defaultOrganizationId: readyDeletionStatus.defaultOrganizationId,
      engineClient,
      tearleads,
    }).then((resolved) => {
      if (!cancelled) setManagementUrl(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [engineClient, readyDeletionStatus, tearleads]);

  const openManageSubscription = useCallback(() => {
    if (!managementUrl || !isSafeHttpsUrl(managementUrl)) return;
    setManagementError(null);
    if (!hostConfig?.openSubscriptionManagement) {
      window.open(managementUrl, "_blank", "noopener,noreferrer");
      return;
    }
    void hostConfig.openSubscriptionManagement(managementUrl).then(
      (outcome) => {
        if (outcome === "native-closed" && mountedRef.current) {
          void loadStatus();
        }
      },
      (error: unknown) => {
        logError("Failed to open subscription management", error);
        if (mountedRef.current) {
          setManagementError(
            "Could not open subscription management. Open your store subscription settings directly.",
          );
        }
      },
    );
  }, [hostConfig, loadStatus, logError, managementUrl, mountedRef]);

  return {
    clearManagementError: useCallback(() => setManagementError(null), []),
    managementError,
    managementUrl,
    openManageSubscription,
  };
}

function useLocalWipeExecutor(input: {
  readonly clearSessions: () => void;
  readonly dispatch: (event: DeleteAccountEvent) => DeleteAccountState;
}) {
  const { clearSessions, dispatch } = input;
  const hostConfig = useOptionalAppHostConfig();
  const identity = useIdentity();
  const purchases = useOptionalPurchases();
  const { log, logError } = useLog();

  return useCallback(
    async (wipe: {
      readonly requestId: number;
      readonly signingFingerprint: string;
      readonly wasLastIdentity: boolean;
    }) => {
      const bgController = hostConfig?.backgroundSyncController;
      try {
        const warnings = await runLocalAccountWipe({
          clearBackgroundSyncProfile: bgController
            ? () => bgController.clearProfile()
            : undefined,
          clearNativeCache: hostConfig?.clearNativeCache,
          clearSessions,
          destroyKey: identity.destroyKey,
          logError,
          purchases,
          signingFingerprint: wipe.signingFingerprint,
          wasLastIdentity: wipe.wasLastIdentity,
        });
        log("Account deleted and local data wiped");
        dispatch({
          requestId: wipe.requestId,
          type: "local-cleanup-succeeded",
          warnings,
        });
      } catch (error: unknown) {
        logError("Local cleanup failed after account deletion", error);
        const message =
          error instanceof Error && error.message.length > 0
            ? error.message
            : "Your account was permanently deleted on the server, but local data cleanup on this device did not finish. Retry local cleanup to remove remaining keys and files.";
        dispatch({
          message,
          requestId: wipe.requestId,
          type: "local-cleanup-failed",
        });
      }
    },
    [
      clearSessions,
      dispatch,
      hostConfig,
      identity.destroyKey,
      log,
      logError,
      purchases,
    ],
  );
}

function shouldLoadStatusForActiveView(
  status: DeleteAccountState["status"],
  loadedFor: string | null,
  signingFingerprint: string,
): boolean {
  if (
    status === "deleting" ||
    status === "cleaning-local" ||
    status === "local-cleanup-failed"
  ) {
    return false;
  }
  return (
    loadedFor !== signingFingerprint ||
    status === "signed-out" ||
    status === "deleted"
  );
}

function useDeleteAccountStateController(input: {
  readonly canManageSessions: boolean;
  readonly isActiveView: boolean;
}) {
  const { canManageSessions, isActiveView } = input;
  const tearleads = useTearleads();
  const identity = useIdentity();
  const { logError } = useLog();
  const [state, setState] = useState<DeleteAccountState>(
    INITIAL_DELETE_ACCOUNT_STATE,
  );
  const stateRef = useRef<DeleteAccountState>(INITIAL_DELETE_ACCOUNT_STATE);
  const requestIdRef = useRef(0);
  const loadedForRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const dispatch = useCallback((event: DeleteAccountEvent) => {
    const next = transitionDeleteAccount(stateRef.current, event);
    if (next !== stateRef.current) {
      stateRef.current = next;
      if (mountedRef.current) setState(next);
    }
    return next;
  }, []);

  const loadStatus = useCallback(async () => {
    if (!canManageSessions || !identity.signingFingerprint) return;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const entered = dispatch({ requestId, type: "load-started" });
    if (entered.status !== "loading-status" || entered.requestId !== requestId)
      return;
    loadedForRef.current = identity.signingFingerprint;
    try {
      const deletionStatus = await getAccountDeletionStatus(tearleads);
      dispatch({ deletionStatus, requestId, type: "load-succeeded" });
    } catch (error: unknown) {
      logError("Failed to load account deletion status", error);
      dispatch({
        message: describeAccountDeletionLoadError(error),
        requestId,
        type: "load-failed",
      });
    }
  }, [
    canManageSessions,
    dispatch,
    identity.signingFingerprint,
    logError,
    tearleads,
  ]);

  useEffect(() => {
    if (!canManageSessions || !identity.signingFingerprint) {
      loadedForRef.current = null;
      dispatch({ type: "signed-out" });
      return;
    }
    if (
      isActiveView &&
      shouldLoadStatusForActiveView(
        stateRef.current.status,
        loadedForRef.current,
        identity.signingFingerprint,
      )
    ) {
      void loadStatus();
    }
  }, [
    canManageSessions,
    dispatch,
    identity.signingFingerprint,
    isActiveView,
    loadStatus,
  ]);

  return {
    dispatch,
    loadedForRef,
    loadStatus,
    mountedRef,
    requestIdRef,
    state,
    stateRef,
  };
}

function reportDeleteAccountFailure(input: {
  readonly dispatch: (event: DeleteAccountEvent) => DeleteAccountState;
  readonly error: unknown;
  readonly loadStatus: () => Promise<void>;
  readonly logError: (message: string, error: unknown) => void;
  readonly requestId: number;
}): void {
  input.logError("Account deletion failed", input.error);
  const failure = classifyAccountDeletionError(input.error);
  input.dispatch({
    keepConfirmationOpen: failure.keepConfirmationOpen,
    message: failure.message,
    requestId: input.requestId,
    ...(failure.requireTwoFactor ? { requireTwoFactor: true } : {}),
    type: "delete-failed",
  });
  if (failure.refreshStatus) void input.loadStatus();
}

function useConfirmDeleteAccount(input: {
  readonly dispatch: (event: DeleteAccountEvent) => DeleteAccountState;
  readonly engineClient: EngineClient | null;
  readonly executeLocalWipe: ReturnType<typeof useLocalWipeExecutor>;
  readonly loadStatus: () => Promise<void>;
  readonly requestIdRef: MutableRefObject<number>;
}) {
  const { dispatch, engineClient, executeLocalWipe, loadStatus, requestIdRef } =
    input;
  const tearleads = useTearleads();
  const identity = useIdentity();
  const { logError } = useLog();

  return useCallback(
    async (deleteInput: DeleteAccountInput) => {
      const signingFingerprint =
        identity.signingFingerprint ?? tearleads.identity.signingFingerprint;
      if (!signingFingerprint) return;
      const wasLastIdentity = identity.localIdentities.every(
        (item) => item.signingFingerprint === signingFingerprint,
      );
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;
      const entered = dispatch({
        requestId,
        signingFingerprint,
        type: "delete-started",
        wasLastIdentity,
      });
      if (entered.status !== "deleting" || entered.requestId !== requestId)
        return;

      try {
        const result = await deleteAccount(tearleads, deleteInput, {
          client: engineClient ?? undefined,
        });
        const cleaning = dispatch({
          requestId,
          result,
          type: "delete-succeeded",
        });
        if (cleaning.status === "cleaning-local") {
          await executeLocalWipe({
            requestId,
            signingFingerprint,
            wasLastIdentity,
          });
        }
      } catch (error: unknown) {
        reportDeleteAccountFailure({
          dispatch,
          error,
          loadStatus,
          logError,
          requestId,
        });
      }
    },
    [
      dispatch,
      engineClient,
      executeLocalWipe,
      identity.localIdentities,
      identity.signingFingerprint,
      loadStatus,
      logError,
      requestIdRef,
      tearleads,
    ],
  );
}

function useRetryLocalCleanup(input: {
  readonly dispatch: (event: DeleteAccountEvent) => DeleteAccountState;
  readonly executeLocalWipe: ReturnType<typeof useLocalWipeExecutor>;
  readonly requestIdRef: MutableRefObject<number>;
  readonly stateRef: MutableRefObject<DeleteAccountState>;
}) {
  const { dispatch, executeLocalWipe, requestIdRef, stateRef } = input;
  return useCallback(() => {
    const current = stateRef.current;
    if (current.status !== "local-cleanup-failed") return;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const entered = dispatch({ requestId, type: "retry-local-cleanup" });
    if (entered.status === "cleaning-local") {
      void executeLocalWipe({
        requestId,
        signingFingerprint: current.signingFingerprint,
        wasLastIdentity: current.wasLastIdentity,
      });
    }
  }, [dispatch, executeLocalWipe, requestIdRef, stateRef]);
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
  const engineClient = useIdentityEngineClient();
  const controller = useDeleteAccountStateController({
    canManageSessions,
    isActiveView,
  });
  const { dispatch, loadedForRef, loadStatus, mountedRef, requestIdRef } =
    controller;
  const { state, stateRef } = controller;

  const management = useNativeSubscriptionManagement({
    engineClient,
    loadStatus,
    mountedRef,
    readyDeletionStatus: state.status === "ready" ? state.deletionStatus : null,
  });
  const executeLocalWipe = useLocalWipeExecutor({ clearSessions, dispatch });
  const confirmDelete = useConfirmDeleteAccount({
    dispatch,
    engineClient,
    executeLocalWipe,
    loadStatus,
    requestIdRef,
  });
  const retryLocalCleanup = useRetryLocalCleanup({
    dispatch,
    executeLocalWipe,
    requestIdRef,
    stateRef,
  });

  const resetAndNavigate = useCallback(
    (navigate: () => void) => {
      loadedForRef.current = null;
      dispatch({ type: "reset" });
      navigate();
    },
    [dispatch, loadedForRef],
  );

  return {
    busy: isDeleteAccountBusy(state),
    closeConfirmation: useCallback(
      () => dispatch({ type: "close-confirmation" }),
      [dispatch],
    ),
    confirmDelete,
    dismissToGeneral: useCallback(
      () => resetAndNavigate(onDismissToGeneral),
      [onDismissToGeneral, resetAndNavigate],
    ),
    managementError: management.managementError,
    managementUrl: management.managementUrl,
    openConfirmation: useCallback(
      () => dispatch({ type: "open-confirmation" }),
      [dispatch],
    ),
    openManageSubscription: management.openManageSubscription,
    refreshStatus: useCallback(() => {
      management.clearManagementError();
      return loadStatus();
    }, [loadStatus, management]),
    retryLocalCleanup,
    setNativeAcknowledgement: useCallback(
      (acknowledged: boolean) =>
        dispatch({ acknowledged, type: "toggle-native-acknowledgement" }),
      [dispatch],
    ),
    startFresh: useCallback(
      () => resetAndNavigate(onStartFresh),
      [onStartFresh, resetAndNavigate],
    ),
    state,
  };
}

export type DeleteAccountFlow = ReturnType<typeof useDeleteAccountFlow>;
