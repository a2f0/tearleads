import {
  loadLocalOrganizationContainerGrants,
  loadLocalOrganizationDirectoryAndGroups,
  loadLocalOrganizationGroupContainers,
  loadLocalOrganizationGroupMembers,
  loadLocalOrganizationUserDetail,
  withVerifiedLeaveRequests,
  withVerifiedUserLeaveRequest,
} from "../../workflows/organizations";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import { leaveRequestVerifier } from "./organizationLeaveRequestVerifier";
import { activeOrganizationDataRuntime } from "./organizationWorkflowRuntime";

export async function loadLocalOrganizationDirectory(
  runtimeService: InternalRuntime,
  organizationId?: string,
) {
  const active = activeOrganizationDataRuntime(runtimeService, organizationId);
  if (!active) return null;
  return withVerifiedLeaveRequests(
    await loadLocalOrganizationDirectoryAndGroups({
      currentUserId: active.userId,
      execSql: active.runtime.infra.execSql,
      organizationId: active.organizationId,
    }),
    leaveRequestVerifier(runtimeService, active.runtime, active),
  );
}

export async function loadLocalOrgGrants(
  runtimeService: InternalRuntime,
  organizationId?: string,
) {
  const active = activeOrganizationDataRuntime(runtimeService, organizationId);
  if (!active) return null;
  return loadLocalOrganizationContainerGrants({
    currentUserId: active.userId,
    execSql: active.runtime.infra.execSql,
    organizationId: active.organizationId,
  });
}

export async function loadLocalOrgGroupContainers(
  runtimeService: InternalRuntime,
  groupId: string,
  organizationId?: string,
) {
  const active = activeOrganizationDataRuntime(runtimeService, organizationId);
  if (!active || groupId.length === 0) return null;
  return loadLocalOrganizationGroupContainers({
    currentUserId: active.userId,
    execSql: active.runtime.infra.execSql,
    groupId,
    organizationId: active.organizationId,
  });
}

export async function loadLocalOrgGroupMembers(
  runtimeService: InternalRuntime,
  groupId: string,
  organizationId?: string,
) {
  const active = activeOrganizationDataRuntime(runtimeService, organizationId);
  if (!active || groupId.length === 0) return null;
  return loadLocalOrganizationGroupMembers({
    currentUserId: active.userId,
    execSql: active.runtime.infra.execSql,
    groupId,
    organizationId: active.organizationId,
  });
}

export async function loadLocalOrgUserDetail(
  runtimeService: InternalRuntime,
  userId: string,
  organizationId?: string,
) {
  const active = activeOrganizationDataRuntime(runtimeService, organizationId);
  if (!active || userId.length === 0) return null;
  return withVerifiedUserLeaveRequest(
    await loadLocalOrganizationUserDetail({
      currentUserId: active.userId,
      execSql: active.runtime.infra.execSql,
      organizationId: active.organizationId,
      userId,
    }),
    active.organizationId,
    leaveRequestVerifier(runtimeService, active.runtime, active),
  );
}
