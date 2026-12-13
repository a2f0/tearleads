import type {
  DomainScope,
  EngineClient,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useState } from "react";
import { projectEngineDirectoryAndGroups } from "../engine/engineOrgReadModelAdapter";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { subscribeOrganizationReadModelRealtime } from "./organizationReadModelRealtime";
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

function subscribeEngineOrgReadModelDemand(
  engineClient: EngineClient,
  tearleads: ReturnType<typeof useTearleads>,
  activeScope: OrganizationReadModelDemandScope,
  onProjection: (projection: OrganizationDirectoryAndGroups | null) => void,
): () => void {
  let active = true;
  let requestSeq = 0;
  const loadFromEngine = () => {
    const seq = ++requestSeq;
    void engineClient
      .dispatch({
        method: "getOrgReadModel",
        organizationId: activeScope.organizationId,
        requesterUserId: activeScope.userId,
      })
      .then((response) => {
        if (!active || seq !== requestSeq || response.kind !== "orgReadModel") {
          return;
        }
        onProjection(
          response.readModel
            ? projectEngineDirectoryAndGroups(
                response.readModel,
                activeScope.userId,
              )
            : null,
        );
      })
      .catch((error: unknown) => {
        if (!active || seq !== requestSeq) return;
        tearleads.runtime
          ?.input?.()
          ?.util?.logError?.(
            "Failed to read organization model from engine.",
            error,
          );
      });
  };
  const unsubscribe = engineClient.subscribe("org-manager", loadFromEngine);
  loadFromEngine();
  return () => {
    active = false;
    requestSeq += 1;
    unsubscribe();
  };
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
  const organizationId = input.appData.auth.organizationId;
  const userId = input.appData.auth.userId;
  const domainScope = input.appData.state.domainScope;
  const activeScope = useMemo(
    () =>
      input.appData.auth.isAuthenticated &&
      input.appData.infra.dbStatus === "ready" &&
      typeof organizationId === "string" &&
      typeof userId === "string"
        ? { domainScope, organizationId, userId }
        : null,
    [
      domainScope,
      input.appData.auth.isAuthenticated,
      input.appData.infra.dbStatus,
      organizationId,
      userId,
    ],
  );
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
    if (engineClient) {
      return subscribeEngineOrgReadModelDemand(
        engineClient,
        tearleads,
        activeScope,
        applyProjection,
      );
    }
    return subscribeOrganizationReadModelRealtime(
      tearleads,
      organizationId,
      async () => {
        applyProjection(
          await tearleads.organizations.loadLocalDirectoryAndGroups(),
        );
      },
    );
  }, [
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
