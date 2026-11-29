import type {
  DomainScope,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useState } from "react";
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

export function useOrganizationReadModelDemand(input: {
  readonly appData: Pick<RuntimeSnapshot, "auth" | "infra" | "state">;
  readonly enabled: boolean;
}): {
  readonly projection: OrganizationDirectoryAndGroups | null;
  readonly revision: number;
  readonly scope: OrganizationReadModelDemandScope | null;
} {
  const tearleads = useTearleads();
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
    return subscribeOrganizationReadModelRealtime(
      tearleads,
      organizationId,
      async () => {
        const projection =
          await tearleads.organizations.loadLocalDirectoryAndGroups();
        setProjectionState((current) => ({
          projection,
          revision:
            current && isSameScope(current.scope, activeScope)
              ? current.revision + 1
              : 1,
          scope: activeScope,
        }));
      },
    );
  }, [canDemandProjection, demanded, activeScope, organizationId, tearleads]);

  if (!projectionState || !isSameScope(projectionState.scope, activeScope)) {
    return { projection: null, revision: 0, scope: activeScope };
  }
  return {
    projection: projectionState.projection,
    revision: projectionState.revision,
    scope: activeScope,
  };
}
