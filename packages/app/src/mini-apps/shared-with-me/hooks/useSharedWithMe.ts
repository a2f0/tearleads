import { useCallback, useMemo } from "react";
import {
  listEngineLocalOrganizations,
  refreshEngineUserOrganizations,
} from "../../../providers/engine/engineOrgQueries";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { useOptionalDeviceFirstContainerContents } from "../../../stores/device-first/DeviceFirstProvider";
import { useOrganizationNames } from "../../shared/organizations/useOrganizationNames";
import {
  buildSharedWithMeRows,
  type SharedWithMeRow,
} from "../model/sharedWithMeRows";
import {
  type OrganizationSyncChoices,
  useOrganizationSyncChoices,
} from "./useOrganizationSyncChoices";
import { useSharedWithMeRefresh } from "./useSharedWithMeRefresh";

function leaveRequestIds(memberships: OrganizationSyncChoices["memberships"]): {
  leavableOrganizationIds: ReadonlySet<string>;
  leaveRequestedOrganizationIds: ReadonlySet<string>;
} {
  const listed = [...(memberships?.values() ?? [])];
  return {
    leavableOrganizationIds: new Set(
      listed.flatMap((membership) =>
        membership.isPersonalOrganizationOwner
          ? []
          : [membership.organizationId],
      ),
    ),
    leaveRequestedOrganizationIds: new Set(
      listed.flatMap((membership) =>
        membership.leaveRequestedAt === null ? [] : [membership.organizationId],
      ),
    ),
  };
}

export interface SharedWithMeModel {
  readonly cancelRefresh: () => void;
  readonly isRefreshing: boolean;
  readonly ready: boolean;
  readonly refresh: () => Promise<void>;
  readonly refreshError: string | null;
  readonly rows: ReadonlyArray<SharedWithMeRow>;
  readonly syncChoices: OrganizationSyncChoices;
}

/**
 * Every folder this user can reach, and every organization they hold a
 * container of, read from the local container tree. Membership needs no
 * request: each Members recipient holds the organization's metadata root, and
 * shared folders arrive with their organization attached.
 */
export function useSharedWithMe(): SharedWithMeModel {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const scopeKey = appData.state.domainScope;
  const { containerStore: tree, reconciler } =
    useOptionalDeviceFirstContainerContents();
  const snapshot = useTearleadsExternalStoreSnapshot(tree);
  const listLocalOrganizations = useCallback(
    () =>
      engineClient
        ? listEngineLocalOrganizations(engineClient)
        : tearleads.organizations.listLocalOrganizations(),
    [engineClient, tearleads],
  );
  const refreshMemberships = useCallback(
    () =>
      engineClient
        ? refreshEngineUserOrganizations(engineClient, {
            apiBaseUrl,
            tearleads,
          })
        : tearleads.organizations.memberships.refresh(),
    [apiBaseUrl, engineClient, tearleads],
  );
  const {
    cancelRefresh,
    isRefreshing,
    namesRefreshRevision,
    refresh,
    refreshError,
  } = useSharedWithMeRefresh({
    canReachServer:
      appData.infra.dbStatus === "ready" &&
      appData.auth.isAuthenticated &&
      appData.state.online,
    logError: appData.util.logError,
    reconciler,
    refreshMemberships,
    scopeKey,
  });
  const namesById = useOrganizationNames({
    excludedOrganizationId: null,
    listLocalOrganizations,
    nodes: snapshot.nodes,
    ready: snapshot.ready,
    refreshRevision: namesRefreshRevision,
  });
  const syncChoices = useOrganizationSyncChoices();
  const { memberships, pausedOrganizationIds } = syncChoices;
  const activeOrganizationId = appData.auth.organizationId ?? null;
  const rows = useMemo(
    () =>
      buildSharedWithMeRows({
        activeOrganizationId,
        ...leaveRequestIds(memberships),
        namesById,
        nodes: snapshot.nodes,
        pausedOrganizationIds,
      }),
    [
      activeOrganizationId,
      memberships,
      namesById,
      pausedOrganizationIds,
      snapshot.nodes,
    ],
  );
  return {
    cancelRefresh,
    isRefreshing,
    ready: snapshot.ready,
    refresh,
    refreshError,
    rows,
    syncChoices,
  };
}
