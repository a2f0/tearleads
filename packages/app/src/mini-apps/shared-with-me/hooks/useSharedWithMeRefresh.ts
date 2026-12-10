import type {
  OrganizationMembership,
  ReconciliationService,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { SHARED_WITH_ME_LABELS } from "../labels";
import {
  IDLE_SHARED_WITH_ME_REFRESH,
  type SharedWithMeRefreshEvent,
  transitionSharedWithMeRefresh,
} from "../model/sharedWithMeRefreshMachine";
import {
  executeSharedWithMeRefresh,
  type SharedWithMeRefreshRunOutcome,
} from "../model/sharedWithMeRefreshRun";

interface ActiveRefreshRun {
  readonly controller: AbortController;
  readonly request: object;
}

export interface SharedWithMeRefreshParams {
  readonly canReachServer: boolean;
  readonly logError: (message: string, error?: unknown) => void;
  readonly reconciler: Pick<
    ReconciliationService,
    "reconcileRootContainersNow"
  >;
  readonly refreshMemberships: () => Promise<OrganizationMembership[] | null>;
  readonly scopeKey: unknown;
}

export interface SharedWithMeRefreshControls {
  readonly cancelRefresh: () => void;
  readonly isRefreshing: boolean;
  readonly namesRefreshRevision: number;
  readonly refresh: () => Promise<void>;
  readonly refreshError: string | null;
}

function dispatchRefreshOutcome(input: {
  readonly dispatch: Dispatch<SharedWithMeRefreshEvent>;
  readonly logError: (message: string, error?: unknown) => void;
  readonly outcome: Exclude<
    SharedWithMeRefreshRunOutcome,
    { readonly status: "aborted" }
  >;
  readonly request: object;
}): void {
  if (input.outcome.status === "failed") {
    if (input.outcome.error !== undefined) {
      input.logError("Failed to refresh Shared with Me", input.outcome.error);
    }
    input.dispatch({
      message: SHARED_WITH_ME_LABELS.refreshFailed,
      request: input.request,
      type: "failed",
    });
    return;
  }
  input.dispatch({
    request: input.request,
    type: input.outcome.status === "interrupted" ? "interrupted" : "succeeded",
  });
}

/**
 * Drives manual Refresh for Shared with Me: refreshes server-reported
 * organization memberships (sync pauses and leave requests), re-lists root
 * containers and newly discovered foreign metadata roots, and triggers a fresh
 * local organization-name read.
 */
export function useSharedWithMeRefresh(
  params: SharedWithMeRefreshParams,
): SharedWithMeRefreshControls {
  const { scopeKey } = params;
  const [state, dispatch] = useReducer(
    transitionSharedWithMeRefresh,
    IDLE_SHARED_WITH_ME_REFRESH,
  );
  const [namesRefreshRevision, setNamesRefreshRevision] = useState(0);
  const activeRunRef = useRef<ActiveRefreshRun | null>(null);
  const mountedRef = useRef(true);
  const scopeRef = useRef(scopeKey);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const abortActiveRun = useCallback((reason: string): object | null => {
    const active = activeRunRef.current;
    if (!active) return null;
    activeRunRef.current = null;
    active.controller.abort(new DOMException(reason, "AbortError"));
    return active.request;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortActiveRun("Shared with Me unmounted");
    };
  }, [abortActiveRun]);

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    abortActiveRun("Shared with Me scope changed");
    dispatch({ type: "reset" });
  }, [abortActiveRun, scopeKey]);

  const cancelRefresh = useCallback(() => {
    const request = abortActiveRun("Shared with Me refresh cancelled");
    if (request) dispatch({ request, type: "cancelled" });
  }, [abortActiveRun]);

  const refresh = useCallback(async () => {
    if (activeRunRef.current !== null) return;
    const request = {};
    const controller = new AbortController();
    const startedScope = scopeRef.current;
    const started = paramsRef.current;
    activeRunRef.current = { controller, request };
    dispatch({ request, type: "started" });

    const outcome = await executeSharedWithMeRefresh({
      canReachServerAtEnd: () => paramsRef.current.canReachServer,
      canReachServerAtStart: started.canReachServer,
      isSameScope: () => scopeRef.current === startedScope,
      reconciler: started.reconciler,
      refreshMemberships: started.refreshMemberships,
      signal: controller.signal,
    });

    if (activeRunRef.current?.request === request) {
      activeRunRef.current = null;
    }
    if (!mountedRef.current || outcome.status === "aborted") {
      return;
    }
    if (outcome.status !== "interrupted") {
      setNamesRefreshRevision((current) => current + 1);
    }
    dispatchRefreshOutcome({
      dispatch,
      logError: paramsRef.current.logError,
      outcome,
      request,
    });
  }, []);

  return {
    cancelRefresh,
    isRefreshing: state.status === "refreshing",
    namesRefreshRevision,
    refresh,
    refreshError: state.status === "failed" ? state.message : null,
  };
}
