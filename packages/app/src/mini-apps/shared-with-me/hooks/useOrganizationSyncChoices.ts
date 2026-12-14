import type {
  EngineClient,
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationSyncPauseResult,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  getCachedEngineUserOrganizations,
  refreshEngineUserOrganizations,
  setEngineOrganizationLeaveRequested,
  setEngineOrgSyncPause,
  subscribeEngineUserOrganizations,
} from "../../../providers/engine/engineOrgQueries";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { usePausedOrganizationIds } from "../../../providers/sdk/usePausedOrganizationIds";
import { SHARED_WITH_ME_LABELS } from "../labels";

export interface OrganizationSyncChoices {
  readonly changingOrganizationId: string | null;
  readonly error: string | null;
  /** The user's memberships as the server last reported them, or null. */
  readonly memberships: ReadonlyMap<string, OrganizationMembership> | null;
  /** The organizations whose sync is paused on this device. */
  readonly pausedOrganizationIds: ReadonlySet<string>;
  setLeaveRequested(organizationId: string, requested: boolean): Promise<void>;
  setSyncPaused(organizationId: string, paused: boolean): Promise<void>;
}

function byOrganizationId(
  memberships: readonly OrganizationMembership[],
): ReadonlyMap<string, OrganizationMembership> {
  return new Map(
    memberships.map((membership) => [membership.organizationId, membership]),
  );
}

function pauseErrorMessage(result: OrganizationSyncPauseResult): string | null {
  return result.status === "updated"
    ? null
    : result.message || SHARED_WITH_ME_LABELS.syncChangeFailed;
}

function leaveErrorMessage(
  result: OrganizationLeaveRequestResult,
): string | null {
  return result.status === "updated"
    ? null
    : result.message || SHARED_WITH_ME_LABELS.leaveRequestFailed;
}

interface MembershipViewState {
  readonly loadError: string | null;
  readonly memberships: ReadonlyMap<string, OrganizationMembership> | null;
}

type MembershipViewEvent =
  | {
      readonly cached: ReadonlyArray<OrganizationMembership> | null;
      readonly type: "scope-reset";
    }
  | {
      readonly list: ReadonlyArray<OrganizationMembership>;
      readonly type: "loaded";
    }
  | { readonly message: string; readonly type: "failed" }
  | { readonly type: "offline" }
  | { readonly membership: OrganizationMembership; readonly type: "updated" };

const INITIAL_MEMBERSHIP_VIEW: MembershipViewState = {
  loadError: null,
  memberships: null,
};

function transitionMembershipView(
  state: MembershipViewState,
  event: MembershipViewEvent,
): MembershipViewState {
  switch (event.type) {
    case "scope-reset":
      return {
        loadError: null,
        memberships: event.cached ? byOrganizationId(event.cached) : null,
      };
    case "loaded":
      return {
        loadError: null,
        memberships: byOrganizationId(event.list),
      };
    case "failed":
      return { ...state, loadError: event.message };
    case "offline":
      return state.memberships !== null
        ? state
        : { ...state, memberships: new Map() };
    case "updated":
      return {
        ...state,
        memberships: new Map(state.memberships).set(
          event.membership.organizationId,
          event.membership,
        ),
      };
  }
}

function useEngineMembershipEffect(input: {
  readonly apiBaseUrl: string | undefined;
  readonly canReachServer: boolean;
  readonly dispatch: Dispatch<MembershipViewEvent>;
  readonly engineClient: EngineClient | null;
  readonly logError: (message: string, error: unknown) => void;
  readonly scopeKey: unknown;
  readonly tearleads: Tearleads;
}): void {
  const {
    apiBaseUrl,
    canReachServer,
    dispatch,
    engineClient,
    logError,
    scopeKey,
    tearleads,
  } = input;
  const logErrorRef = useRef(logError);
  logErrorRef.current = logError;
  useEffect(() => {
    void scopeKey;
    if (!engineClient) return undefined;
    let active = true;
    let latestRefreshSeq = 0;
    const unsubscribeMemberships = subscribeEngineUserOrganizations(
      engineClient,
      (list) => {
        if (!active) return;
        // Advance sequence so an earlier in-flight failure cannot stamp a
        // stale `loadError` over a newer loaded membership list.
        latestRefreshSeq += 1;
        dispatch({ list, type: "loaded" });
      },
    );
    if (!canReachServer) {
      // Offline with no prior memberships fetched yet: publish an empty map
      // rather than leaving offline UI waiting on `null`, while preserving any
      // memberships already loaded for this scope.
      dispatch({ type: "offline" });
      return () => {
        active = false;
        latestRefreshSeq += 1;
        unsubscribeMemberships();
      };
    }
    const runRefresh = () => {
      const seq = ++latestRefreshSeq;
      void refreshEngineUserOrganizations(engineClient, {
        apiBaseUrl,
        tearleads,
      }).catch((error: unknown) => {
        if (!active || seq !== latestRefreshSeq) return;
        logErrorRef.current(
          "SharedWithMe: failed to load organization memberships from engine.",
          error,
        );
        dispatch({
          message: SHARED_WITH_ME_LABELS.loadMembershipsFailed,
          type: "failed",
        });
      });
    };
    // Coalesce `org-manager` slice invalidations (including remote membership
    // hints) before fetching `listUserOrganizations` so bursts of local
    // org-manager updates do not trigger redundant network workflows.
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribeSlice = engineClient.subscribe("org-manager", () => {
      if (!active || refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (active) runRefresh();
      }, 250);
    });
    runRefresh();
    return () => {
      active = false;
      latestRefreshSeq += 1;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      unsubscribeMemberships();
      unsubscribeSlice();
    };
  }, [apiBaseUrl, canReachServer, dispatch, engineClient, scopeKey, tearleads]);
}

/** The paused set on this device and the memberships the server reports. */
function useMembershipState() {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const runtime = useTearleadsRuntime();
  const scopeKey = runtime.state.domainScope;
  const canReachServer =
    runtime.infra.dbStatus === "ready" &&
    runtime.auth.isAuthenticated &&
    runtime.state.online;
  const pausedOrganizationIds = usePausedOrganizationIds();
  const [view, dispatch] = useReducer(
    transitionMembershipView,
    INITIAL_MEMBERSHIP_VIEW,
  );

  // Reset memberships only when the identity scope or active engine client
  // changes; transient offline transitions preserve cached memberships.
  useEffect(() => {
    void tearleads;
    dispatch({
      cached: engineClient
        ? getCachedEngineUserOrganizations(engineClient)
        : null,
      type: "scope-reset",
    });
  }, [engineClient, scopeKey, tearleads]);

  useEngineMembershipEffect({
    apiBaseUrl,
    canReachServer,
    dispatch,
    engineClient,
    logError: runtime.util.logError,
    scopeKey,
    tearleads,
  });

  useEffect(() => {
    if (engineClient) return undefined;
    let active = true;
    const membershipConduit = tearleads.organizations.memberships;
    // Every refresh, including one a memberships hint triggers after a change
    // on another device, replaces the list shown here.
    const unsubscribeMemberships = membershipConduit.subscribeToMemberships(
      (list) => {
        if (active) dispatch({ list, type: "loaded" });
      },
    );
    void membershipConduit.refresh();
    return () => {
      active = false;
      unsubscribeMemberships();
    };
  }, [engineClient, scopeKey, tearleads]);

  return {
    apiBaseUrl,
    dispatch,
    engineClient,
    loadError: view.loadError,
    memberships: view.memberships,
    pausedOrganizationIds,
    scopeKey,
    tearleads,
  };
}

/**
 * Runs one membership change at a time. A change that settles after the
 * session switched identities belongs to the old identity and must not touch
 * what this one shows.
 */
function useScopedChange(scopeKey: unknown) {
  const [changingOrganizationId, setChangingOrganizationId] = useState<
    string | null
  >(null);
  const [error, setError] = useState<string | null>(null);
  const scopeRef = useRef(scopeKey);
  const inFlightAttemptRef = useRef<symbol | null>(null);
  useEffect(() => {
    scopeRef.current = scopeKey;
    inFlightAttemptRef.current = null;
    setChangingOrganizationId(null);
    setError(null);
  }, [scopeKey]);

  const runChange = useCallback(
    async (
      organizationId: string,
      change: (isCurrent: () => boolean) => Promise<string | null>,
    ) => {
      if (inFlightAttemptRef.current !== null) return;
      const attempt = Symbol("org-sync-choice");
      inFlightAttemptRef.current = attempt;
      const startedIn = scopeRef.current;
      const isCurrent = () => scopeRef.current === startedIn;
      setChangingOrganizationId(organizationId);
      setError(null);
      let message: string | null;
      try {
        message = await change(isCurrent);
      } catch {
        message = SHARED_WITH_ME_LABELS.syncChangeFailed;
      } finally {
        if (inFlightAttemptRef.current === attempt) {
          inFlightAttemptRef.current = null;
        }
      }
      if (!isCurrent()) return;
      setError(message);
      setChangingOrganizationId(null);
    },
    [],
  );

  return { changingOrganizationId, error, runChange };
}

/**
 * The user's own choices for each organization: the paused set read from this
 * device (so it works offline), the memberships the server reports, and the
 * pause/resume and leave-request actions. One change runs at a time.
 */
export function useOrganizationSyncChoices(): OrganizationSyncChoices {
  const {
    apiBaseUrl,
    dispatch,
    engineClient,
    loadError,
    memberships,
    pausedOrganizationIds,
    scopeKey,
    tearleads,
  } = useMembershipState();
  const { changingOrganizationId, error, runChange } =
    useScopedChange(scopeKey);

  const setSyncPaused = useCallback(
    (organizationId: string, paused: boolean) =>
      runChange(organizationId, async () =>
        pauseErrorMessage(
          engineClient
            ? await setEngineOrgSyncPause(
                engineClient,
                organizationId,
                paused,
                {
                  apiBaseUrl,
                  tearleads,
                },
              )
            : await tearleads.organizations.memberships.setSyncPaused(
                organizationId,
                paused,
              ),
        ),
      ),
    [apiBaseUrl, engineClient, runChange, tearleads],
  );

  const setLeaveRequested = useCallback(
    (organizationId: string, requested: boolean) =>
      runChange(organizationId, async (isCurrent) => {
        const result = engineClient
          ? await setEngineOrganizationLeaveRequested(
              engineClient,
              tearleads,
              organizationId,
              requested,
              apiBaseUrl,
            )
          : await tearleads.organizations.memberships.setLeaveRequested(
              organizationId,
              requested,
            );
        if (result.status === "updated" && isCurrent()) {
          dispatch({ membership: result.membership, type: "updated" });
        }
        return leaveErrorMessage(result);
      }),
    [apiBaseUrl, dispatch, engineClient, runChange, tearleads],
  );

  return {
    changingOrganizationId,
    error: error ?? loadError,
    memberships,
    pausedOrganizationIds,
    setLeaveRequested,
    setSyncPaused,
  };
}
