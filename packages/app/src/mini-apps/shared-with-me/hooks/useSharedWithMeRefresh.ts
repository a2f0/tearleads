import {
  isDatabaseUnavailableError,
  isProjectionVerificationCancelledError,
  type OrganizationMembership,
  type ReconciliationService,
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

interface ActiveRefreshRun {
  readonly controller: AbortController;
  readonly request: object;
}

interface CapturedError {
  readonly error: unknown;
}

type RefreshRunOutcome =
  | { readonly status: "succeeded" }
  | { readonly status: "interrupted" }
  | { readonly error?: unknown; readonly status: "failed" };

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

function isIgnorableRefreshError(error: unknown): boolean {
  return (
    isDatabaseUnavailableError(error) ||
    isProjectionVerificationCancelledError(error)
  );
}

function classifyRefreshOutcome(input: {
  readonly aborted: boolean;
  readonly membershipsError: CapturedError | null;
  readonly membershipsFailed: boolean;
  readonly reconcileError: CapturedError | null;
  readonly sameScope: boolean;
}): RefreshRunOutcome {
  if (input.aborted || !input.sameScope) {
    return { status: "interrupted" };
  }
  const realError =
    (input.reconcileError &&
      !isIgnorableRefreshError(input.reconcileError.error) &&
      input.reconcileError) ||
    (input.membershipsError &&
      !isIgnorableRefreshError(input.membershipsError.error) &&
      input.membershipsError);
  if (realError) {
    return { error: realError.error, status: "failed" };
  }
  if (input.reconcileError || input.membershipsError) {
    return { status: "interrupted" };
  }
  return input.membershipsFailed
    ? { status: "failed" }
    : { status: "succeeded" };
}

async function runMembershipsStep(input: {
  readonly canReachServerAtEnd: () => boolean;
  readonly canReachServerAtStart: boolean;
  readonly refreshMemberships: () => Promise<OrganizationMembership[] | null>;
  readonly signal: AbortSignal;
}): Promise<{
  readonly error: CapturedError | null;
  readonly failed: boolean;
}> {
  try {
    const memberships = await input.refreshMemberships();
    const failed =
      memberships === null &&
      input.canReachServerAtStart &&
      input.canReachServerAtEnd() &&
      !input.signal.aborted;
    return { error: null, failed };
  } catch (error: unknown) {
    return { error: { error }, failed: false };
  }
}

async function runRootReconcileStep(input: {
  readonly isSameScope: () => boolean;
  readonly reconciler: Pick<
    ReconciliationService,
    "reconcileRootContainersNow"
  >;
  readonly signal: AbortSignal;
}): Promise<CapturedError | null> {
  if (input.signal.aborted || !input.isSameScope()) {
    return null;
  }
  try {
    await input.reconciler.reconcileRootContainersNow({
      freshListing: true,
      signal: input.signal,
    });
    return null;
  } catch (error: unknown) {
    return { error };
  }
}

async function executeSharedWithMeRefresh(input: {
  readonly canReachServerAtEnd: () => boolean;
  readonly canReachServerAtStart: boolean;
  readonly isSameScope: () => boolean;
  readonly reconciler: Pick<
    ReconciliationService,
    "reconcileRootContainersNow"
  >;
  readonly refreshMemberships: () => Promise<OrganizationMembership[] | null>;
  readonly signal: AbortSignal;
}): Promise<RefreshRunOutcome> {
  // Refresh memberships first so any cross-device pause or resume takes effect
  // before the root container sweep lists shared folders and org roots.
  const memberships = await runMembershipsStep(input);
  const reconcileError = await runRootReconcileStep(input);
  return classifyRefreshOutcome({
    aborted: input.signal.aborted,
    membershipsError: memberships.error,
    membershipsFailed: memberships.failed,
    reconcileError,
    sameScope: input.isSameScope(),
  });
}

function dispatchRefreshOutcome(input: {
  readonly dispatch: Dispatch<SharedWithMeRefreshEvent>;
  readonly logError: (message: string, error?: unknown) => void;
  readonly outcome: RefreshRunOutcome;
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeRunRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    const active = activeRunRef.current;
    if (active) {
      activeRunRef.current = null;
      active.controller.abort(
        new DOMException("Shared with Me scope changed", "AbortError"),
      );
    }
    dispatch({ type: "reset" });
  }, [scopeKey]);

  const cancelRefresh = useCallback(() => {
    const active = activeRunRef.current;
    if (!active) return;
    activeRunRef.current = null;
    active.controller.abort(
      new DOMException("Shared with Me refresh cancelled", "AbortError"),
    );
    dispatch({ request: active.request, type: "cancelled" });
  }, []);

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
    if (
      controller.signal.aborted ||
      !mountedRef.current ||
      scopeRef.current !== startedScope
    ) {
      return;
    }
    setNamesRefreshRevision((current) => current + 1);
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
