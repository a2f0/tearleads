import type {
  LocalOrganizationSummary,
  Organizations,
} from "@tearleads/client-sdk";
import {
  createEngineOrgManagerActions,
  ensureAuthenticatedEngineSyncSession,
  listEngineLocalOrganizations,
  listEngineOrgSyncPauses,
  listEngineUserOrganizations,
  refreshEngineUserOrganizations,
  setEngineOrganizationLeaveRequested,
  setEngineOrgSyncPause,
} from "@tearleads/client-sdk/engine-workflows";
import type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

function createEngineMembershipsFacade(deps: EngineAuthFacadeDeps) {
  const { engine, origin, shell } = deps;
  const sessionCtx = { apiBaseUrl: origin, tearleads: shell };
  return {
    async loadPausedOrganizationIds() {
      return listEngineOrgSyncPauses(engine);
    },
    async refresh() {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const list = await refreshEngineUserOrganizations(engine, sessionCtx);
      return list ?? (await listEngineUserOrganizations(engine, sessionCtx));
    },
    async setLeaveRequested(organizationId: string, leaveRequested: boolean) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return setEngineOrganizationLeaveRequested(
        engine,
        shell,
        organizationId,
        leaveRequested,
        origin,
      );
    },
    async setSyncPaused(organizationId: string, syncPaused: boolean) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return setEngineOrgSyncPause(
        engine,
        organizationId,
        syncPaused,
        sessionCtx,
      );
    },
  };
}

interface DeviceOrganizations extends Organizations {
  readonly listLocalOrganizations: () => Promise<LocalOrganizationSummary[]>;
  readonly memberships: ReturnType<typeof createEngineMembershipsFacade>;
}

export function createEngineOrganizationsFacade(
  deps: EngineAuthFacadeDeps,
): DeviceOrganizations {
  const { engine, origin, shell } = deps;
  const actions = createEngineOrgManagerActions({
    apiBaseUrl: origin,
    client: engine,
    tearleads: shell,
  });
  return {
    ...actions,
    addUserToGroup(input) {
      return actions.addUserToGroup(
        input.groupId,
        input.targetUserId,
        input.expectedGroupName,
      );
    },
    listLocalOrganizations() {
      return listEngineLocalOrganizations(engine);
    },
    memberships: createEngineMembershipsFacade(deps),
    removeUserFromGroup(input) {
      return actions.removeUserFromGroup(
        input.groupId,
        input.removedUserId,
        input.expectedGroupName,
      );
    },
  };
}
