import type {
  EngineClient,
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationSyncPauseResult,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import {
  getCachedEngineUserOrganizations,
  refreshEngineUserOrganizations,
  setEngineOrganizationLeaveRequested,
  setEngineOrgSyncPause,
  subscribeEngineUserOrganizations,
} from "../../../providers/engine/engineOrgQueries";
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

function useEngineMembershipEffect(input: {
  readonly canReachServer: boolean;
  readonly engineClient: EngineClient | null;
  readonly logError: (message: string, error: unknown) => void;
  readonly scopeKey: unknown;
  readonly setLoadError: (error: string | null) => void;
  readonly setMemberships: Dispatch<
    SetStateAction<ReadonlyMap<string, OrganizationMembership> | null>
  >;
}): void {
  const {
    canReachServer,
    engineClient,
    logError,
    scopeKey,
    setLoadError,
    setMemberships,
  } = input;
  const logErrorRef = useRef(logError);
  logErrorRef.current = logError;
  useEffect(() => {
    if (!engineClient) return undefined;
    let active = true;
    const unsubscribeMemberships = subscribeEngineUserOrganizations(
      engineClient,
      (list) => {
        if (active) {
          setMemberships(byOrganizationId(list));
          setLoadError(null);
        }
      },
    );
    if (!canReachServer) {
      // Offline with no prior memberships fetched yet: publish an empty map
      // rather than leaving offline UI waiting on `null`, while preserving any
      // memberships already loaded for this scope.
      setMemberships((current) => current ?? new Map());
      return () => {
        active = false;
        unsubscribeMemberships();
      };
    }
    const runRefresh = () => {
      void refreshEngineUserOrganizations(engineClient)
        .then(() => {
          if (active) setLoadError(null);
        })
        .catch((error: unknown) => {
          logErrorRef.current(
            "SharedWithMe: failed to load organization memberships from engine.",
            error,
          );
          if (active) {
            setLoadError(SHARED_WITH_ME_LABELS.loadMembershipsFailed);
          }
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
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      unsubscribeMemberships();
      unsubscribeSlice();
    };
  }, [canReachServer, engineClient, scopeKey, setLoadError, setMemberships]);
}

/** The paused set on this device and the memberships the server reports. */
function useMembershipState() {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const runtime = useTearleadsRuntime();
  const scopeKey = runtime.state.domainScope;
  const canReachServer =
    runtime.infra.dbStatus === "ready" &&
    runtime.auth.isAuthenticated &&
    runtime.state.online;
  const pausedOrganizationIds = usePausedOrganizationIds();
  const [memberships, setMemberships] = useState<ReadonlyMap<
    string,
    OrganizationMembership
  > | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Reset memberships only when the identity scope or active engine client
  // changes; transient offline transitions preserve cached memberships.
  useEffect(() => {
    setLoadError(null);
    if (engineClient) {
      const cached = getCachedEngineUserOrganizations(engineClient);
      setMemberships(cached ? byOrganizationId(cached) : null);
      return;
    }
    setMemberships(null);
  }, [engineClient, scopeKey]);

  useEngineMembershipEffect({
    canReachServer,
    engineClient,
    logError: runtime.util.logError,
    scopeKey,
    setLoadError,
    setMemberships,
  });

  useEffect(() => {
    if (engineClient) return undefined;
    let active = true;
    const membershipConduit = tearleads.organizations.memberships;
    // Every refresh, including one a memberships hint triggers after a change
    // on another device, replaces the list shown here.
    const unsubscribeMemberships = membershipConduit.subscribeToMemberships(
      (list) => {
        if (active) setMemberships(byOrganizationId(list));
      },
    );
    void membershipConduit.refresh();
    return () => {
      active = false;
      unsubscribeMemberships();
    };
  }, [engineClient, scopeKey, tearleads]);

  return {
    engineClient,
    loadError,
    memberships,
    pausedOrganizationIds,
    scopeKey,
    setMemberships,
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
    engineClient,
    loadError,
    memberships,
    pausedOrganizationIds,
    scopeKey,
    setMemberships,
    tearleads,
  } = useMembershipState();
  const { changingOrganizationId, error, runChange } =
    useScopedChange(scopeKey);

  const setSyncPaused = useCallback(
    (organizationId: string, paused: boolean) =>
      runChange(organizationId, async () =>
        pauseErrorMessage(
          engineClient
            ? await setEngineOrgSyncPause(engineClient, organizationId, paused)
            : await tearleads.organizations.memberships.setSyncPaused(
                organizationId,
                paused,
              ),
        ),
      ),
    [engineClient, runChange, tearleads],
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
            )
          : await tearleads.organizations.memberships.setLeaveRequested(
              organizationId,
              requested,
            );
        if (result.status === "updated" && isCurrent()) {
          setMemberships((current) =>
            new Map(current).set(organizationId, result.membership),
          );
        }
        return leaveErrorMessage(result);
      }),
    [engineClient, runChange, setMemberships, tearleads],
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
