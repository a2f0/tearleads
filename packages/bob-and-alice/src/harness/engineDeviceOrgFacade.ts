import type {
  OrganizationMemberships,
  Organizations,
} from "@tearleads/client-sdk";
import {
  createEngineOrgManagerActions,
  ensureAuthenticatedEngineSyncSession,
  listEngineAccessiblePendingBlobDeletions,
  listEngineLocalOrganizations,
  listEngineOrgSyncPauses,
  listEnginePendingBlobDeletions,
  listEngineUserOrganizations,
  refreshEngineUserOrganizations,
  setEngineOrganizationLeaveRequested,
  setEngineOrgSyncPause,
  subscribeEngineOrgSyncPauses,
  subscribeEngineUserOrganizations,
} from "@tearleads/client-sdk/engine-workflows";
import type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

function createEngineMembershipsFacade(
  deps: EngineAuthFacadeDeps,
): OrganizationMemberships {
  const { engine, origin, shell } = deps;
  const sessionCtx = { apiBaseUrl: origin, tearleads: shell };
  return {
    appliedRevision() {
      return undefined;
    },
    async loadPausedOrganizationIds() {
      return listEngineOrgSyncPauses(engine);
    },
    async refresh() {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const list = await refreshEngineUserOrganizations(engine, sessionCtx);
      return list ?? (await listEngineUserOrganizations(engine, sessionCtx));
    },
    async setLeaveRequested(organizationId, leaveRequested) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return setEngineOrganizationLeaveRequested(
        engine,
        shell,
        organizationId,
        leaveRequested,
        origin,
      );
    },
    async setSyncPaused(organizationId, syncPaused) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return setEngineOrgSyncPause(
        engine,
        organizationId,
        syncPaused,
        sessionCtx,
      );
    },
    subscribeToMemberships(listener) {
      return subscribeEngineUserOrganizations(engine, listener);
    },
    subscribeToSyncPauses(listener) {
      return subscribeEngineOrgSyncPauses(engine, listener);
    },
  };
}

export function createEngineOrganizationsFacade(
  deps: EngineAuthFacadeDeps,
): Organizations {
  const { engine, origin, shell } = deps;
  const actions = createEngineOrgManagerActions({
    apiBaseUrl: origin,
    client: engine,
    tearleads: shell,
  });
  const sessionCtx = { apiBaseUrl: origin, tearleads: shell };

  return {
    ...shell.organizations,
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
    listPendingBlobDeletions(organizationId, query) {
      return listEnginePendingBlobDeletions(
        engine,
        organizationId,
        query,
        sessionCtx,
      );
    },
    listAccessiblePendingBlobDeletions(organizationId, query) {
      return listEngineAccessiblePendingBlobDeletions(
        engine,
        organizationId,
        query,
        sessionCtx,
      );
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
