import type {
  DomainScope,
  LocalOrganizationSummary,
  SessionContext,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import { createOrganizationViaEngine } from "../../../providers/engine/engineOrgProvision";
import { listEngineLocalOrganizations } from "../../../providers/engine/engineOrgQueries";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useLog } from "../../../providers/logging/LogProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import type {
  OrganizationWorkspace,
  OrgSwitcherState,
} from "./orgSwitcherTypes";
import { useOrganizationIndexRefreshKey } from "./useOrganizationIndexRefreshKey";
import { useOrgSwitcherController } from "./useOrgSwitcherController";

function isOrganizationWorkspace(
  organization: LocalOrganizationSummary,
): organization is OrganizationWorkspace {
  return organization.rootContainerId !== null;
}

/**
 * Backs the org-manager organization switcher: enumerates the organization
 * workspaces the user can reach locally and lets them pick which one is active
 * or provision a new one. Selecting an organization updates the single active
 * organization; Explorer and the Organizations dashboard show every
 * organization independently.
 */
export function useOrgSwitcher({
  activeContainerId,
  activeOrganizationId,
  databaseReady,
  enabled,
  interactionDisabled = false,
  operationScopeKey,
  scopeKey,
}: {
  activeContainerId: string | null;
  activeOrganizationId: string | null;
  databaseReady: boolean;
  enabled: boolean;
  interactionDisabled?: boolean | undefined;
  operationScopeKey: string;
  scopeKey: DomainScope;
}): OrgSwitcherState {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const { logError } = useLog();
  const organizationIndexRefreshKey = useOrganizationIndexRefreshKey({
    scopeKey,
    tearleads,
  });
  const listLocalOrganizations = useCallback(
    async () =>
      (engineClient
        ? await listEngineLocalOrganizations(engineClient)
        : await tearleads.organizations.listLocalOrganizations()
      ).filter(isOrganizationWorkspace),
    [engineClient, tearleads],
  );
  const provisionOrganization = useCallback(
    (organizationProfileName: string) =>
      engineClient
        ? createOrganizationViaEngine(engineClient, tearleads, apiBaseUrl, {
            organizationProfileName,
          })
        : tearleads.session.createOrganization({ organizationProfileName }),
    [apiBaseUrl, engineClient, tearleads],
  );
  const setSessionContext = useCallback(
    (context: SessionContext) => tearleads.session.setContext(context),
    [tearleads],
  );

  return useOrgSwitcherController({
    activeContainerId,
    activeOrganizationId,
    databaseReady,
    enabled,
    interactionDisabled,
    listLocalOrganizations,
    logError,
    organizationIndexRefreshKey,
    operationScopeKey,
    provisionOrganization,
    scopeKey,
    setSessionContext,
  });
}
