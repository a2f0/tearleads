import {
  type DomainScope,
  type EngineClient,
  subscribeToDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";
import { useEffect, useState } from "react";
import {
  buildAccessibleOrganizationIds,
  useStableOrganizationIds,
} from "../../stores/sync-queues/useRecoverySummary";
import { useOptionalEngineHost } from "../engine/EngineProvider";
import { listEngineLocalOrganizations } from "../engine/engineOrgQueries";
import { useOptionalEngineSlice } from "../engine/useEngineSlice";
import {
  getScopeOrganizationMembershipIds,
  recordScopeOrganizationMemberships,
  subscribeScopeOrganizationMemberships,
} from "./scopeOrganizationMemberships";
import { useTearleads, useTearleadsRuntime } from "./TearleadsProvider";

const LOCAL_ORGS_COALESCE_MS = 350;

function useServerMembershipOrganizationIds(
  tearleads: Tearleads,
  domainScope: DomainScope,
): ReadonlyArray<string> | null {
  const [serverIds, setServerIds] = useState<ReadonlyArray<string> | null>(() =>
    getScopeOrganizationMembershipIds(domainScope),
  );

  useEffect(() => {
    setServerIds(getScopeOrganizationMembershipIds(domainScope));
    const unsubStore = subscribeScopeOrganizationMemberships(
      domainScope,
      () => {
        setServerIds(getScopeOrganizationMembershipIds(domainScope));
      },
    );
    const conduit = tearleads.organizations?.memberships;
    const unsubConduit =
      typeof conduit?.subscribeToMemberships === "function"
        ? conduit.subscribeToMemberships((memberships) => {
            recordScopeOrganizationMemberships(domainScope, memberships);
          })
        : undefined;
    return () => {
      unsubStore();
      unsubConduit?.();
    };
  }, [domainScope, tearleads]);

  return serverIds;
}

/**
 * Offline fallback before the server has reported memberships for this scope:
 * reads only organizations with a persisted workspace root (`rootContainerId !==
 * null`), coalescing sync-coordinator bursts and dropping out-of-order results.
 * Dangling non-root folders and `container_recovery_folders` rows are excluded
 * so detached organizations still surface in Recovery while offline.
 */
function useOfflineRootOrganizationIds(params: {
  readonly domainScope: DomainScope;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly engineSliceRevision: number;
  readonly tearleads: Tearleads;
  readonly userId: string | null;
}): ReadonlyArray<string> | null {
  const {
    domainScope,
    enabled,
    engineClient,
    engineSliceRevision,
    tearleads,
    userId,
  } = params;
  const [rootOrgIds, setRootOrgIds] = useState<ReadonlyArray<string> | null>(
    null,
  );

  useEffect(() => {
    void engineSliceRevision;
    const listLocalOrganizations =
      tearleads.organizations?.listLocalOrganizations;
    if (
      !enabled ||
      (!engineClient && typeof listLocalOrganizations !== "function")
    ) {
      setRootOrgIds(null);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let requestVersion = 0;

    const loadRoots = () => {
      const version = ++requestVersion;
      const listPromise = engineClient
        ? listEngineLocalOrganizations(engineClient, userId ?? undefined)
        : tearleads.organizations.listLocalOrganizations();
      void listPromise
        .then((organizations) => {
          if (cancelled || version !== requestVersion) return;
          const next = organizations
            .filter((org) => org.rootContainerId !== null)
            .map((org) => org.organizationId)
            .sort();
          setRootOrgIds((current) =>
            current !== null &&
            current.length === next.length &&
            current.every((id, index) => id === next[index])
              ? current
              : next,
          );
        })
        .catch(() => undefined);
    };

    const scheduleReload = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        loadRoots();
      }, LOCAL_ORGS_COALESCE_MS);
    };

    loadRoots();
    const unsubSync = subscribeToDomainSyncCoordinator(
      domainScope,
      scheduleReload,
    );
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      unsubSync();
    };
  }, [
    domainScope,
    enabled,
    engineClient,
    engineSliceRevision,
    tearleads,
    userId,
  ]);

  return rootOrgIds;
}

/**
 * Shared accessible-organization set for Recovery queries across Explorer,
 * Sync Status tray, and System Monitor.
 *
 * Uses the server-authoritative membership list whenever available so an
 * organization the user was removed from is immediately classified as detached
 * even if local-only or unpruned folders remain on disk. While offline (before
 * memberships have been reported), falls back to locally provisioned workspace
 * roots (`rootContainerId !== null`) plus the active/default session orgs.
 */
export function useAccessibleOrganizationIds(input?: {
  readonly ready?: boolean | undefined;
}): ReadonlyArray<string> | undefined {
  const tearleads = useTearleads();
  const runtime = useTearleadsRuntime();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const orgSlice = useOptionalEngineSlice("org-manager");
  const ready = input?.ready ?? true;
  const dbReady = runtime.infra.dbStatus === "ready";
  const domainScope = runtime.state.domainScope;
  const serverIds = useServerMembershipOrganizationIds(tearleads, domainScope);
  const offlineRootIds = useOfflineRootOrganizationIds({
    domainScope,
    enabled: ready && dbReady && serverIds === null,
    engineClient,
    engineSliceRevision: orgSlice?.revision ?? 0,
    tearleads,
    userId: runtime.auth.userId ?? null,
  });

  const knownOrganizationIds = serverIds ?? offlineRootIds;
  const resolved =
    ready && knownOrganizationIds !== null
      ? buildAccessibleOrganizationIds({
          currentOrganizationId: runtime.auth.organizationId ?? null,
          defaultOrganizationId: runtime.auth.defaultOrganizationId ?? null,
          knownOrganizationIds,
        })
      : undefined;

  return useStableOrganizationIds(resolved);
}
