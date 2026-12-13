import type {
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationSyncPauseResult,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import {
  listEngineUserOrganizations,
  setEngineOrganizationLeaveRequested,
  setEngineOrgSyncPause,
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

/** The paused set on this device and the memberships the server reports. */
function useMembershipState() {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const runtime = useTearleadsRuntime();
  const scopeKey = runtime.state.domainScope;
  const canReachServer =
    runtime.infra?.dbStatus === "ready" &&
    runtime.auth?.isAuthenticated === true &&
    runtime.state?.online === true;
  const pausedOrganizationIds = usePausedOrganizationIds();
  const [memberships, setMemberships] = useState<ReadonlyMap<
    string,
    OrganizationMembership
  > | null>(null);

  useEffect(() => {
    let active = true;
    setMemberships(null);
    if (engineClient) {
      if (!canReachServer) return;
      void listEngineUserOrganizations(engineClient)
        .then((list) => {
          if (active) setMemberships(byOrganizationId(list));
        })
        .catch(() => undefined);
      return () => {
        active = false;
      };
    }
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
  }, [canReachServer, engineClient, scopeKey, tearleads]);

  return {
    engineClient,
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
    error,
    memberships,
    pausedOrganizationIds,
    setLeaveRequested,
    setSyncPaused,
  };
}
