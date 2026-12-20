import type {
  DomainScope,
  EngineClient,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import {
  hydrateEngineCustomGroupNames,
  projectEngineDirectoryAndGroups,
  syncEngineOrgReadModelOnce,
} from "@tearleads/client-sdk/engine-workflows";
import { useEffect, useMemo, useState } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../host/AppHostConfigProvider";
import { createGroupNameRetry } from "./groupNameRetryMachine";
import type { RuntimeSnapshot } from "./TearleadsProvider";
import { useTearleads } from "./TearleadsProvider";

export interface OrganizationReadModelDemandScope {
  readonly domainScope: DomainScope;
  readonly organizationId: string;
  readonly userId: string;
}

function isSameScope(
  left: OrganizationReadModelDemandScope | null,
  right: OrganizationReadModelDemandScope | null,
): boolean {
  return (
    left !== null &&
    right !== null &&
    left.domainScope === right.domainScope &&
    left.organizationId === right.organizationId &&
    left.userId === right.userId
  );
}

async function loadEngineOrgReadModelProjection(input: {
  readonly activeScope: OrganizationReadModelDemandScope;
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient;
  readonly initialSyncTriggered: boolean;
  readonly isCurrent: () => boolean;
  readonly onInitialSyncTriggered: () => void;
  readonly onNamesMissed: (delayMs: number) => void;
  readonly onProjection: (
    projection: OrganizationDirectoryAndGroups | null,
  ) => void;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  const { activeScope, apiBaseUrl, engineClient, isCurrent, tearleads } = input;
  const response = await engineClient.dispatch({
    method: "getOrgReadModel",
    organizationId: activeScope.organizationId,
    requesterUserId: activeScope.userId,
  });
  if (!isCurrent() || response.kind !== "orgReadModel") {
    return;
  }
  if (
    !response.readModel.state &&
    !input.initialSyncTriggered &&
    tearleads.network.online
  ) {
    input.onInitialSyncTriggered();
    await syncEngineOrgReadModelOnce(
      engineClient,
      activeScope.organizationId,
      activeScope.userId,
      { onlyIfMissing: true },
    ).catch(() => null);
    return;
  }
  const projected = projectEngineDirectoryAndGroups(
    response.readModel,
    activeScope.userId,
  );
  if (!projected) {
    input.onProjection(null);
    return;
  }
  const hydrated = await hydrateEngineCustomGroupNames({
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    client: engineClient,
    directory: projected,
    onMissed: input.onNamesMissed,
    tearleads,
  });
  if (isCurrent()) {
    input.onProjection(hydrated);
  }
}

function subscribeEngineOrgReadModelDemand(
  engineClient: EngineClient,
  tearleads: ReturnType<typeof useTearleads>,
  activeScope: OrganizationReadModelDemandScope,
  apiBaseUrl: string | undefined,
  onProjection: (projection: OrganizationDirectoryAndGroups | null) => void,
): () => void {
  let active = true;
  let requestSeq = 0;
  let initialSyncTriggered = false;
  const loadFromEngine = (retry: boolean) => {
    nameRetry.send({ retry, type: "read-started" });
    const seq = ++requestSeq;
    const isCurrent = () => active && seq === requestSeq;
    void loadEngineOrgReadModelProjection({
      activeScope,
      apiBaseUrl,
      engineClient,
      initialSyncTriggered,
      isCurrent,
      onInitialSyncTriggered: () => {
        initialSyncTriggered = true;
      },
      onNamesMissed: (delayMs) => {
        if (!isCurrent()) return;
        const retryAt = Date.now() + delayMs;
        nameRetry.send({ retryAt, type: "names-missed" });
      },
      onProjection,
      tearleads,
    }).catch((error: unknown) => {
      if (!isCurrent()) return;
      tearleads.runtime
        ?.input?.()
        ?.util?.logError?.(
          "Failed to read organization model from engine.",
          error,
        );
    });
  };
  const nameRetry = createGroupNameRetry(() => loadFromEngine(true));
  const unsubscribe = engineClient.subscribe("org-manager", () =>
    loadFromEngine(false),
  );
  // A finished sync may have brought what a group name was missing.
  const unsubscribeSync = engineClient.subscribe("explorer", () =>
    nameRetry.send({ type: "sync-finished" }),
  );
  loadFromEngine(false);
  return () => {
    active = false;
    requestSeq += 1;
    unsubscribe();
    unsubscribeSync();
    nameRetry.stop();
  };
}

function useActiveOrganizationDemandScope(
  appData: Pick<RuntimeSnapshot, "auth" | "infra" | "state">,
): OrganizationReadModelDemandScope | null {
  const { isAuthenticated, organizationId, userId } = appData.auth;
  const { dbStatus } = appData.infra;
  const { domainScope } = appData.state;
  return useMemo(
    () =>
      isAuthenticated &&
      dbStatus === "ready" &&
      typeof organizationId === "string" &&
      typeof userId === "string"
        ? { domainScope, organizationId, userId }
        : null,
    [dbStatus, domainScope, isAuthenticated, organizationId, userId],
  );
}

export function useOrganizationReadModelDemand(input: {
  readonly appData: Pick<RuntimeSnapshot, "auth" | "infra" | "state">;
  readonly enabled: boolean;
}): {
  readonly projection: OrganizationDirectoryAndGroups | null;
  readonly revision: number;
  readonly scope: OrganizationReadModelDemandScope | null;
} {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const organizationId = input.appData.auth.organizationId;
  const activeScope = useActiveOrganizationDemandScope(input.appData);
  const [demandedScope, setDemandedScope] =
    useState<OrganizationReadModelDemandScope | null>(null);
  const [projectionState, setProjectionState] = useState<{
    readonly projection: OrganizationDirectoryAndGroups | null;
    readonly revision: number;
    readonly scope: OrganizationReadModelDemandScope;
  } | null>(null);
  const demanded = isSameScope(demandedScope, activeScope);
  const canDemandProjection =
    input.appData.state.online && activeScope !== null;

  useEffect(() => {
    if (!activeScope) {
      setDemandedScope(null);
    } else if (input.enabled) {
      setDemandedScope(activeScope);
    }
  }, [activeScope, input.enabled]);

  useEffect(() => {
    if (!demanded || !canDemandProjection || !organizationId || !activeScope) {
      return;
    }
    const applyProjection = (
      projection: OrganizationDirectoryAndGroups | null,
    ) => {
      setProjectionState((current) => ({
        projection,
        revision:
          current && isSameScope(current.scope, activeScope)
            ? current.revision + 1
            : 1,
        scope: activeScope,
      }));
    };
    if (!engineClient) {
      return;
    }
    return subscribeEngineOrgReadModelDemand(
      engineClient,
      tearleads,
      activeScope,
      apiBaseUrl,
      applyProjection,
    );
  }, [
    apiBaseUrl,
    canDemandProjection,
    demanded,
    activeScope,
    engineClient,
    organizationId,
    tearleads,
  ]);

  if (!projectionState || !isSameScope(projectionState.scope, activeScope)) {
    return { projection: null, revision: 0, scope: activeScope };
  }
  return {
    projection: projectionState.projection,
    revision: projectionState.revision,
    scope: activeScope,
  };
}
