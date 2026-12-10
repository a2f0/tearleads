import type { UpdateOrganizationMembershipRequest } from "@tearleads/validators/request";
import type {
  OrganizationMembershipResponse,
  OrganizationMembershipsResponse,
} from "@tearleads/validators/response";
import type { OrganizationLeaveRequest } from "@tearleads/validators/util";
import { sha256Base64Url } from "../../utils/sha256";
import {
  runListOrganizationMembershipsWorkflow,
  runRequestOrganizationLeaveWorkflow,
  runUpdateOrganizationMembershipWorkflow,
  runWithdrawOrganizationLeaveRequestWorkflow,
} from "../../workflows/organizations/memberships";
import type { ApiServiceRuntime } from "../runtime";

/**
 * An opaque token for one membership list: two lists share it exactly when
 * their rows are equal, in the order the list is served. It covers every
 * field of every row, so a field added to the row changes it too.
 */
function organizationMembershipsRevision(
  memberships: OrganizationMembershipsResponse["memberships"],
): string {
  return sha256Base64Url(JSON.stringify(memberships));
}

async function readMembershipList(
  db: ApiServiceRuntime["db"],
  userId: string,
): Promise<OrganizationMembershipsResponse & { readonly revision: string }> {
  const { memberships } = await runListOrganizationMembershipsWorkflow(
    db,
    userId,
  );
  return {
    memberships,
    revision: organizationMembershipsRevision(memberships),
  };
}

export async function listOrganizationMemberships(
  runtime: ApiServiceRuntime,
  sessionUserId: string,
): Promise<OrganizationMembershipsResponse> {
  return readMembershipList(runtime.db, sessionUserId);
}

/**
 * The revision `listOrganizationMemberships` would return for the user now,
 * from one read of their rows. The realtime gateway answers a declaration
 * with it, so a client whose list is unchanged does not read it again.
 */
export async function readOrganizationMembershipsRevision(
  db: ApiServiceRuntime["db"],
  userId: string,
): Promise<string> {
  return (await readMembershipList(db, userId)).revision;
}

export async function updateOrganizationMembership(
  runtime: ApiServiceRuntime,
  organizationId: string,
  sessionUserId: string,
  input: UpdateOrganizationMembershipRequest,
): Promise<OrganizationMembershipResponse> {
  return runUpdateOrganizationMembershipWorkflow(runtime.db, {
    organizationId,
    syncPaused: input.syncPaused,
    userId: sessionUserId,
  });
}

export async function requestOrganizationLeave(
  runtime: ApiServiceRuntime,
  organizationId: string,
  sessionUserId: string,
  request: OrganizationLeaveRequest,
): Promise<OrganizationMembershipResponse> {
  return runRequestOrganizationLeaveWorkflow(runtime.db, {
    organizationId,
    request,
    userId: sessionUserId,
  });
}

export async function withdrawOrganizationLeaveRequest(
  runtime: ApiServiceRuntime,
  organizationId: string,
  sessionUserId: string,
): Promise<OrganizationMembershipResponse> {
  return runWithdrawOrganizationLeaveRequestWorkflow(runtime.db, {
    organizationId,
    userId: sessionUserId,
  });
}
