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

function toGroupSummary(
  group: EngineOrgGroupSummary,
  organizationId: string,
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
    name: group.name,
    nameUnreadable: group.nameUnreadable,
    organizationId,
  };
}

export function projectEngineDirectoryAndGroups(
  readModel: EngineOrgReadModelResult,
  requesterUserId: string | null,
): OrganizationDirectoryAndGroups | null {
  if (!readModel.state) {
    return null;
  }
  const { organizationId, state } = readModel;
  const users = readModel.directoryUsers.map((user) =>
    toDirectoryUser(user, requesterUserId),
  );
  const groups = readModel.groups.map((group) =>
    toGroupSummary(group, organizationId),
  );
  return {
    directory: {
      currentUser: {
        isOrgAdmin: readModel.requesterIsAdmin,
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
function toGrantedContainer(grant: EngineOrgContainerGrantSummary) {
  return {
    containerId: grant.containerId,
    createdAt: grant.createdAt,
    updatedAt: grant.updatedAt,
    containerDisplayName: grant.containerName,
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
): OrganizationContainerGrant | null {
  if (
    !isOrganizationContainerGrantSubjectType(grant.subjectType) ||
    !isOrganizationGroupContainerAccessLevel(grant.accessLevel)
  ) {
    return null;
  }
  const isGroup = grant.subjectType === "group";
  return {
    ...toGrantedContainer(grant),
    accessLevel: grant.accessLevel,
    groupId: isGroup ? grant.subjectId : null,
    groupName: grant.groupName,
    signingKeyFingerprint: isGroup ? null : grant.signingKeyFingerprint,
    subjectId: grant.subjectId,
    subjectType: grant.subjectType,
    userId: isGroup ? null : grant.subjectId,
  };
}

export function projectEngineGroupContainers(
  readModel: EngineOrgReadModelResult,
  groupId: string,
): OrganizationGroupContainers | null {
  if (!readModel.state) return null;
  const containers: OrganizationGroupContainer[] = [];
  for (const grant of readModel.grants) {
    if (grant.subjectType !== "group" || grant.subjectId !== groupId) continue;
    if (!isOrganizationGroupContainerAccessLevel(grant.accessLevel)) continue;
    containers.push({
      ...toGrantedContainer(grant),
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
): OrganizationContainerGrants | null {
  if (!readModel.state) return null;
  const grants = readModel.grants
    .map(toContainerGrant)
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
  const groups = readModel.groups
    .filter((group) => userGroupIds.has(group.groupId))
    .map((group) => toGroupSummary(group, readModel.organizationId));
  const directGrants: OrganizationContainerGrant[] = [];
  const groupGrants: OrganizationContainerGrant[] = [];
  for (const rawGrant of readModel.grants) {
    const projected = toContainerGrant(rawGrant);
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
