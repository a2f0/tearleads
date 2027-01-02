import type { EngineClient } from "@tearleads/client-sdk";
import {
  listEngineLocalOrganizations,
  subscribeEngineSliceInvalidations,
} from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useState } from "react";
import {
  buildAccessibleOrganizationIds,
  useStableOrganizationIds,
} from "../../stores/sync-queues/useRecoverySummary";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useTearleadsRuntime } from "./TearleadsProvider";

const LOCAL_ORGS_COALESCE_MS = 350;

/**
 * The organizations whose workspace root this device holds, or null until it
 * has read them. Reads that bursts of sync ask for are joined into one, and an
 * answer that a later read overtook is dropped. An organization of which only
 * other folders or `container_recovery_folders` rows are left is not among
 * them, so what it left behind shows in Recovery.
 */
function useRootOrganizationIds(params: {
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
}): ReadonlyArray<string> | null {
  const { enabled, engineClient } = params;
  const [rootOrgIds, setRootOrgIds] = useState<ReadonlyArray<string> | null>(
    null,
  );

  useEffect(() => {
    if (!enabled || !engineClient) {
      setRootOrgIds(null);
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let requestVersion = 0;

    const loadRoots = () => {
      const version = ++requestVersion;
      void listEngineLocalOrganizations(engineClient)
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
    // The engine reports a root that it takes off the device, or puts on it,
    // as a change of the folders and not of the organizations.
    const unsubEngine = subscribeEngineSliceInvalidations(
      engineClient,
      ["explorer"],
      scheduleReload,
    );
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      unsubEngine();
    };
  }, [enabled, engineClient]);

  return rootOrgIds;
}

/**
 * Shared accessible-organization set for Recovery queries across Explorer,
 * Sync Status tray, and System Monitor.
 *
 * These are the organizations whose workspace root is on this device, which the
 * engine takes off it once the user loses access, plus the active and default
 * organizations of the session.
 */
export function useAccessibleOrganizationIds(input?: {
  readonly ready?: boolean | undefined;
}): ReadonlyArray<string> | undefined {
  const runtime = useTearleadsRuntime();
  const engineClient = useIdentityEngineClient();
  const ready = input?.ready ?? true;
  const dbReady = runtime.infra.dbStatus === "ready";
  const knownOrganizationIds = useRootOrganizationIds({
    enabled: ready && dbReady,
    engineClient,
  });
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
