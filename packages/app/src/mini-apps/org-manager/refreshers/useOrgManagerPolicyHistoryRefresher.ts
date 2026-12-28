import type { OrganizationPolicyHistory } from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useReducer,
  useRef,
} from "react";
import type { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import type { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import { isSettledOrganizationPolicyHistoryPage } from "../policy-history/organizationPolicyHistoryPages";
import {
  type PolicyHistoryHydrationEvent,
  type PolicyHistoryHydrationStatus,
  transitionPolicyHistoryHydration,
} from "../policy-history/policyHistoryHydrationState";
import {
  beginManagedLoading,
  clearErrorIfRequested,
  getRefreshBehavior,
  type PolicyHistoryRefreshOptions,
  setUnknownError,
} from "../refresh";
import {
  applyMergedPolicyHistory,
  type PolicyHistoryActions,
  runLocalFirstPolicyHistoryLoad,
} from "./policyHistoryRefreshLoad";

interface OrgManagerPolicyHistoryRefresherInput {
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly beginRequest: ReturnType<typeof useOrgManagerRequestGuard>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly markOrganizationPolicyHistorySettled: () => void;
  readonly orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  readonly scopeKey?: string | undefined;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
  readonly setOrganizationPolicyHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
}

/**
 * Scope-bound local snapshot painter that never cancels the active foreground
 * `organizationPolicyHistory` catch-up, while automatically dropping stale
 * in-flight local reads on any scope change (organization, user, database,
 * signing key) or unmount via `beginRequest("organizationPolicyHistoryLocal")`.
 */
function useLocalPolicyHistoryPainter(input: {
  readonly actions: PolicyHistoryActions;
  readonly beginRequest: ReturnType<typeof useOrgManagerRequestGuard>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly dispatchHydration: Dispatch<PolicyHistoryHydrationEvent>;
  readonly markSettled: () => void;
  readonly onlineRef: { readonly current: boolean };
  readonly organizationId: string | null;
  readonly setHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
}) {
  const {
    actions,
    beginRequest,
    canLoadAuthenticatedOrgData,
    dispatchHydration,
    markSettled,
    onlineRef,
    organizationId,
    setHistory,
  } = input;

  return useCallback(async () => {
    const isCurrentLocalPaint = beginRequest("organizationPolicyHistoryLocal");
    if (
      !isCurrentLocalPaint() ||
      !canLoadAuthenticatedOrgData ||
      !organizationId
    ) {
      return;
    }
    try {
      const localPage = await actions.loadLocalPolicyHistory();
      if (
        !isCurrentLocalPaint() ||
        localPage === null ||
        localPage.organizationId !== organizationId
      ) {
        return;
      }
      applyMergedPolicyHistory(setHistory, localPage, "local");
      dispatchHydration({
        complete: isSettledOrganizationPolicyHistoryPage(localPage),
        online: onlineRef.current,
        type: "page_updated",
      });
      markSettled();
    } catch {
      // Progressive local repaints are best-effort; foreground catch-up
      // surfaces any verification or storage failure explicitly.
    }
  }, [
    actions,
    beginRequest,
    canLoadAuthenticatedOrgData,
    dispatchHydration,
    markSettled,
    onlineRef,
    organizationId,
    setHistory,
  ]);
}

function usePolicyHistoryHydrationState(
  scopeKey: string,
  online: boolean,
  setError: Dispatch<SetStateAction<string | null>>,
) {
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const ownErrorRef = useRef<string | null>(null);
  const [hydrationStatus, dispatchHydration] = useReducer(
    transitionPolicyHistoryHydration,
    "unavailable",
  );

  const previousScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (previousScopeRef.current === scopeKey) {
      return;
    }
    previousScopeRef.current = scopeKey;
    ownErrorRef.current = null;
    dispatchHydration({ online: onlineRef.current, type: "reset" });
  }, [scopeKey]);

  useEffect(() => {
    dispatchHydration({ online, type: "connectivity_changed" });
  }, [online]);

  const clearOwnError = useCallback(() => {
    const previousError = ownErrorRef.current;
    ownErrorRef.current = null;
    if (previousError !== null) {
      setError((current) => (current === previousError ? null : current));
    }
  }, [setError]);

  const recordOwnError = useCallback(
    (nextError: unknown) => {
      setUnknownError((message) => {
        ownErrorRef.current = message;
        setError(message);
      }, nextError);
    },
    [setError],
  );

  const resetOwnError = useCallback(() => {
    ownErrorRef.current = null;
  }, []);

  return {
    clearOwnError,
    dispatchHydration,
    hydrationStatus,
    onlineRef,
    recordOwnError,
    resetOwnError,
  };
}

interface PolicyHistoryRefreshCallbackInput {
  readonly actions: PolicyHistoryActions;
  readonly beginRequest: ReturnType<typeof useOrgManagerRequestGuard>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly clearOwnError: () => void;
  readonly dispatchHydration: Dispatch<PolicyHistoryHydrationEvent>;
  readonly markSettled: () => void;
  readonly online: boolean;
  readonly onlineRef: { readonly current: boolean };
  readonly recordOwnError: (error: unknown) => void;
  readonly resetOwnError: () => void;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
}

async function runPolicyHistoryRefresh(
  input: PolicyHistoryRefreshCallbackInput,
  options: PolicyHistoryRefreshOptions,
): Promise<void> {
  const isCurrentRequest = input.beginRequest(
    options.preservePagination
      ? "organizationPolicyHistoryLive"
      : "organizationPolicyHistory",
  );
  if (!isCurrentRequest()) {
    return;
  }
  if (!input.canLoadAuthenticatedOrgData) {
    beginManagedLoading(
      input.beginRequest,
      input.setLoading,
      "organizationPolicyHistory",
      false,
    )();
    input.beginRequest("organizationPolicyHistoryLocal");
    input.setHistory(null);
    input.dispatchHydration({
      online: input.onlineRef.current,
      type: "reset",
    });
    return;
  }

  const { shouldClearError, shouldManageLoading } = getRefreshBehavior(options);
  const releaseLoading = beginManagedLoading(
    input.beginRequest,
    input.setLoading,
    "organizationPolicyHistory",
    shouldManageLoading,
  );
  if (shouldClearError) {
    input.resetOwnError();
  }
  clearErrorIfRequested(shouldClearError, input.setError);
  input.dispatchHydration({ online: input.online, type: "refresh_started" });

  let finalComplete = false;
  try {
    finalComplete = await runLocalFirstPolicyHistoryLoad({
      actions: input.actions,
      clearOwnError: input.clearOwnError,
      isCurrentRequest,
      markSettled: input.markSettled,
      onRetainedComplete: (complete) => {
        finalComplete = complete;
      },
      online: input.online,
      setHistory: input.setHistory,
      supersedeLocalPaints: () => {
        input.beginRequest("organizationPolicyHistoryLocal");
      },
    });
  } catch (nextError) {
    if (isCurrentRequest()) {
      input.recordOwnError(nextError);
    }
  } finally {
    if (isCurrentRequest()) {
      input.dispatchHydration({
        complete: finalComplete,
        online: input.onlineRef.current,
        type: "refresh_settled",
      });
      releaseLoading();
      input.markSettled();
    }
  }
}

function usePolicyHistoryRefreshCallback(
  input: PolicyHistoryRefreshCallbackInput,
) {
  const {
    actions,
    beginRequest,
    canLoadAuthenticatedOrgData,
    clearOwnError,
    dispatchHydration,
    markSettled,
    online,
    onlineRef,
    recordOwnError,
    resetOwnError,
    setError,
    setHistory,
    setLoading,
  } = input;

  return useCallback(
    (options: PolicyHistoryRefreshOptions = {}) =>
      runPolicyHistoryRefresh(
        {
          actions,
          beginRequest,
          canLoadAuthenticatedOrgData,
          clearOwnError,
          dispatchHydration,
          markSettled,
          online,
          onlineRef,
          recordOwnError,
          resetOwnError,
          setError,
          setHistory,
          setLoading,
        },
        options,
      ),
    [
      actions,
      beginRequest,
      canLoadAuthenticatedOrgData,
      clearOwnError,
      dispatchHydration,
      markSettled,
      online,
      onlineRef,
      recordOwnError,
      resetOwnError,
      setError,
      setHistory,
      setLoading,
    ],
  );
}

/**
 * Local-first organization policy history refresher, closed hydration state,
 * and non-cancelling local snapshot painter.
 */
export function useOrgManagerPolicyHistoryRefresher(
  input: OrgManagerPolicyHistoryRefresherInput,
): {
  readonly hydrationStatus: PolicyHistoryHydrationStatus;
  readonly paintLocalOrganizationPolicyHistory: () => Promise<void>;
  readonly refreshOrganizationPolicyHistory: (
    options?: PolicyHistoryRefreshOptions,
  ) => Promise<void>;
} {
  const organizationId = input.appData.auth.organizationId;
  const online = input.appData.state?.online ?? true;
  const hydration = usePolicyHistoryHydrationState(
    input.scopeKey ?? organizationId ?? "",
    online,
    input.setError,
  );
  const paintLocalOrganizationPolicyHistory = useLocalPolicyHistoryPainter({
    actions: input.orgManagerActions,
    beginRequest: input.beginRequest,
    canLoadAuthenticatedOrgData: input.canLoadAuthenticatedOrgData,
    dispatchHydration: hydration.dispatchHydration,
    markSettled: input.markOrganizationPolicyHistorySettled,
    onlineRef: hydration.onlineRef,
    organizationId,
    setHistory: input.setOrganizationPolicyHistory,
  });
  const refreshOrganizationPolicyHistory = usePolicyHistoryRefreshCallback({
    actions: input.orgManagerActions,
    beginRequest: input.beginRequest,
    canLoadAuthenticatedOrgData: input.canLoadAuthenticatedOrgData,
    clearOwnError: hydration.clearOwnError,
    dispatchHydration: hydration.dispatchHydration,
    markSettled: input.markOrganizationPolicyHistorySettled,
    online,
    onlineRef: hydration.onlineRef,
    recordOwnError: hydration.recordOwnError,
    resetOwnError: hydration.resetOwnError,
    setError: input.setError,
    setHistory: input.setOrganizationPolicyHistory,
    setLoading: input.setLoading,
  });

  return {
    hydrationStatus: hydration.hydrationStatus,
    paintLocalOrganizationPolicyHistory,
    refreshOrganizationPolicyHistory,
  };
}
