import type {
  EngineOrgContainerGrantSummary,
  EngineOrgDataUsageSummary,
  EngineOrgDirectoryUserSummary,
  EngineOrgGroupSummary,
  EngineOrgReadModelResult,
} from "@tearleads/core/engine-wasm";
import {
  isOrganizationContainerGrantSubjectType,
  isOrganizationGroupContainerAccessLevel,
  ORGANIZATION_DOCUMENT_USAGE_CATEGORIES,
  type OrganizationDocumentUsageCategory,
  type OrganizationDocumentUsageCategoryBreakdown,
} from "@tearleads/validators/response";
import {
  type OrganizationLeaveRequest,
  OrganizationLeaveRequestSchema,
} from "@tearleads/validators/util";
import type {
  OrganizationContainerGrant,
  OrganizationContainerGrants,
  OrganizationDataUsage,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
  OrganizationGroupContainer,
  OrganizationGroupContainers,
  OrganizationGroupMembers,
  OrganizationGroupSummary,
  OrganizationUserDetail,
} from "../../client";

function parseStoredLeaveRequest(
  raw: string | null,
): OrganizationLeaveRequest | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = OrganizationLeaveRequestSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function toDirectoryUser(
  user: EngineOrgDirectoryUserSummary,
  requesterUserId: string | null,
): OrganizationDirectoryUser {
  return {
    createdAt: user.createdAt,
    disabledAt: user.disabledAt,
    disabledByUserId: user.disabledByUserId,
    encapsulationKeyFingerprint: user.encapsulationKeyFingerprint ?? "",
    isPersonalOrganizationOwner: user.isPersonalOrganizationOwner,
    isSelf: requesterUserId !== null && user.userId === requesterUserId,
    joinedAt: user.joinedAt ?? "",
    leaveRequest: parseStoredLeaveRequest(user.leaveRequest),
    profileDocumentId: user.profileDocumentId,
    signingKeyFingerprint: user.signingKeyFingerprint ?? "",
    status: user.status === "disabled" ? "disabled" : "active",
    twoFactorRequired: user.twoFactorRequired,
    updatedAt: user.updatedAt,
    userId: user.userId,
  };
}

function resolveEngineGroupName(
  group: EngineOrgGroupSummary,
  memberGroupId: string | null,
): string {
  if (group.name.length > 0) return group.name;
  if (!group.isBuiltin || !memberGroupId) return "";
  return group.groupId === memberGroupId ? "Members" : "Admins";
}

function toGroupSummary(
  group: EngineOrgGroupSummary,
  organizationId: string,
  memberGroupId: string | null,
): OrganizationGroupSummary {
  const hasCurrentState =
    group.stateHash !== null &&
    group.stateVersion !== null &&
    group.keyEpoch !== null &&
    group.memberCount !== null;
  return {
    createdAt: group.createdAt,
    currentState: hasCurrentState
      ? {
          keyEpoch: group.keyEpoch,
          keyFingerprint: group.keyFingerprint ?? "",
          memberCount: group.memberCount,
          stateHash: group.stateHash,
          version: group.stateVersion,
        }
      : null,
    groupId: group.groupId,
    isBuiltin: group.isBuiltin,
    name: resolveEngineGroupName(group, memberGroupId),
    // Only opening the signed name tells, which the name hydration does.
    nameUnreadable: group.nameUnreadable,
    organizationId,
  };
}

function isRequesterOrgAdmin(
  readModel: EngineOrgReadModelResult,
  requesterUserId: string | null,
): boolean {
  if (!requesterUserId) return false;
  const memberGroupId = readModel.state?.memberGroupId ?? null;
  const adminGroupIds = new Set(
    readModel.groups
      .filter(
        (group) =>
          group.isBuiltin &&
          resolveEngineGroupName(group, memberGroupId) === "Admins",
      )
      .map((group) => group.groupId),
  );
  if (
    readModel.groupMembers.some(
      (member) =>
        member.userId === requesterUserId && adminGroupIds.has(member.groupId),
    )
  ) {
    return true;
  }
  return readModel.directoryUsers.some(
    (user) =>
      user.userId === requesterUserId && user.isPersonalOrganizationOwner,
  );
}

export function projectEngineDirectoryAndGroups(
  readModel: EngineOrgReadModelResult,
  requesterUserId: string | null,
): OrganizationDirectoryAndGroups | null {
  if (!readModel.state) {
    return null;
  }
  const { organizationId, state } = readModel;
  const users = [...readModel.directoryUsers]
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((user) => toDirectoryUser(user, requesterUserId));
  const groups = [...readModel.groups]
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((group) => toGroupSummary(group, organizationId, state.memberGroupId));
  return {
    directory: {
      currentUser: {
        isOrgAdmin: isRequesterOrgAdmin(readModel, requesterUserId),
      },
      organizationId,
      profileDocumentId: state.profileDocumentId,
      users,
    },
    groups,
    memberGroupId: state.memberGroupId ?? "",
    readModelCursor: state.cursor ?? readModel.appliedCursor ?? "",
  };
}

export function projectEngineGroupMembers(
  readModel: EngineOrgReadModelResult,
  groupId: string,
): OrganizationGroupMembers | null {
  if (!readModel.state) return null;
  const groupExists =
    readModel.state.memberGroupId === groupId ||
    readModel.groups.some((group) => group.groupId === groupId);
  if (!groupExists) return null;
  const members = readModel.groupMembers
    .filter((member) => member.groupId === groupId)
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((member) => ({
      role: member.role === "admin" ? ("admin" as const) : ("member" as const),
      userId: member.userId,
    }));
  return {
    groupId,
    members,
    organizationId: readModel.organizationId,
  };
}

/** What a grant says of its container, whoever has the grant. */
function toGrantedContainer(
  grant: EngineOrgContainerGrantSummary,
  containerNamesById: ReadonlyMap<string, string | null>,
) {
  return {
    containerId: grant.containerId,
    createdAt: grant.createdAt,
    updatedAt: grant.updatedAt,
    containerDisplayName: containerNamesById.get(grant.containerId) ?? null,
    depth: grant.depth,
    isBuiltin: grant.isBuiltin,
    metadataAccessEpoch: grant.metadataAccessEpoch,
    metadataAccessStateHash: grant.metadataAccessStateHash,
    metadataDocumentId: grant.metadataDocumentId,
    parentId: grant.parentId,
  };
}

function toContainerGrant(
  grant: EngineOrgContainerGrantSummary,
  groupNamesById: ReadonlyMap<string, string>,
  containerNamesById: ReadonlyMap<string, string | null>,
): OrganizationContainerGrant | null {
  if (
    !isOrganizationContainerGrantSubjectType(grant.subjectType) ||
    !isOrganizationGroupContainerAccessLevel(grant.accessLevel)
  ) {
    return null;
  }
  const isGroup = grant.subjectType === "group";
  return {
    ...toGrantedContainer(grant, containerNamesById),
    accessLevel: grant.accessLevel,
    groupId: isGroup ? grant.subjectId : null,
    groupName: isGroup ? (groupNamesById.get(grant.subjectId) ?? null) : null,
    signingKeyFingerprint: isGroup ? null : grant.signingKeyFingerprint,
    subjectId: grant.subjectId,
    subjectType: grant.subjectType,
    userId: isGroup ? null : grant.subjectId,
  };
}

export function projectEngineGroupContainers(
  readModel: EngineOrgReadModelResult,
  groupId: string,
  containerNamesById: ReadonlyMap<string, string | null>,
): OrganizationGroupContainers | null {
  if (!readModel.state) return null;
  const containers: OrganizationGroupContainer[] = [];
  for (const grant of readModel.grants) {
    if (grant.subjectType !== "group" || grant.subjectId !== groupId) continue;
    if (!isOrganizationGroupContainerAccessLevel(grant.accessLevel)) continue;
    containers.push({
      ...toGrantedContainer(grant, containerNamesById),
      accessLevel: grant.accessLevel,
    });
  }
  return {
    containers,
    groupId,
    organizationId: readModel.organizationId,
  };
}

export function projectEngineContainerGrants(
  readModel: EngineOrgReadModelResult,
  containerNamesById: ReadonlyMap<string, string | null>,
): OrganizationContainerGrants | null {
  if (!readModel.state) return null;
  const groupNamesById = new Map(
    readModel.groups.map((group) => [
      group.groupId,
      resolveEngineGroupName(group, readModel.state?.memberGroupId ?? null),
    ]),
  );
  if (
    readModel.state.memberGroupId &&
    !groupNamesById.has(readModel.state.memberGroupId)
  ) {
    groupNamesById.set(readModel.state.memberGroupId, "Members");
  }
  const grants = readModel.grants
    .map((grant) => toContainerGrant(grant, groupNamesById, containerNamesById))
    .filter((grant): grant is OrganizationContainerGrant => grant !== null);
  return {
    grants,
    organizationId: readModel.organizationId,
  };
}

export function projectEngineUserDetail(
  readModel: EngineOrgReadModelResult,
  userId: string,
  requesterUserId: string | null,
  containerNamesById: ReadonlyMap<string, string | null>,
): OrganizationUserDetail | null {
  if (!readModel.state) return null;
  const rawUser = readModel.directoryUsers.find(
    (entry) => entry.userId === userId,
  );
  if (!rawUser) return null;
  const userGroupIds = new Set(
    readModel.groupMembers
      .filter((member) => member.userId === userId)
      .map((member) => member.groupId),
  );
  const groupNamesById = new Map(
    readModel.groups.map((group) => [
      group.groupId,
      resolveEngineGroupName(group, readModel.state?.memberGroupId ?? null),
    ]),
  );
  if (
    readModel.state.memberGroupId &&
    !groupNamesById.has(readModel.state.memberGroupId)
  ) {
    groupNamesById.set(readModel.state.memberGroupId, "Members");
  }
  const memberGroupId = readModel.state?.memberGroupId ?? null;
  const groups = readModel.groups
    .filter((group) => userGroupIds.has(group.groupId))
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map((group) =>
      toGroupSummary(group, readModel.organizationId, memberGroupId),
    );
  const directGrants: OrganizationContainerGrant[] = [];
  const groupGrants: OrganizationContainerGrant[] = [];
  for (const rawGrant of readModel.grants) {
    const projected = toContainerGrant(
      rawGrant,
      groupNamesById,
      containerNamesById,
    );
    if (!projected) continue;
    if (projected.subjectType === "user" && projected.subjectId === userId) {
      directGrants.push(projected);
    } else if (
      projected.subjectType === "group" &&
      userGroupIds.has(projected.subjectId)
    ) {
      groupGrants.push(projected);
    }
  }
  return {
    grants: { directGrants, groupGrants },
    groups,
    organizationId: readModel.organizationId,
    user: toDirectoryUser(rawUser, requesterUserId),
  };
}

function normalizeCategoryBreakdown(
  summary: EngineOrgDataUsageSummary,
): OrganizationDocumentUsageCategoryBreakdown[] {
  const byCategory = new Map<
    OrganizationDocumentUsageCategory,
    OrganizationDocumentUsageCategoryBreakdown
  >();
  for (const item of summary.categoryBreakdown) {
    byCategory.set(item.category, {
      byteLength: item.byteLength,
      category: item.category,
      documentCount: item.documentCount,
      updateCount: item.updateCount,
    });
  }
  return ORGANIZATION_DOCUMENT_USAGE_CATEGORIES.map(
    (category) =>
      byCategory.get(category) ?? {
        byteLength: 0,
        category,
        documentCount: 0,
        updateCount: 0,
      },
  );
}

export function projectEngineDataUsage(
  readModel: EngineOrgReadModelResult,
): OrganizationDataUsage | null {
  if (!readModel.dataUsage) return null;
  const usage = readModel.dataUsage;
  return {
    blobs: {
      blobCount: usage.blobCount,
      byteLength: usage.blobByteLength,
    },
    documents: {
      breakdown: normalizeCategoryBreakdown(usage),
      byteLength: usage.documentByteLength,
      documentCount: usage.documentCount,
      updateCount: usage.documentUpdateCount,
    },
    organizationId: readModel.organizationId,
    totalByteLength: usage.totalByteLength,
  };
}
