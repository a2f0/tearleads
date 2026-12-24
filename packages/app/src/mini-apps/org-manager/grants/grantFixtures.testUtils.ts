import type {
  OrganizationDirectoryUser,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import type { NamedGrant } from "./namedGrants";

export function makeGrant(overrides: Partial<NamedGrant> = {}): NamedGrant {
  return {
    accessLevel: "write",
    containerDisplayName: "Roadmap",
    containerId: "container-1",
    createdAt: "2026-05-20T12:00:00.000Z",
    depth: 0,
    groupId: null,
    groupName: null,
    isBuiltin: false,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "access-state-hash",
    metadataDocumentId: null,
    parentId: null,
    personName: null,
    signingKeyFingerprint: null,
    subjectId: "user-bob",
    subjectType: "user",
    updatedAt: "2026-05-20T12:00:00.000Z",
    userId: "user-bob",
    ...overrides,
  };
}

export function makeGroup(
  overrides: Partial<OrganizationGroupSummary> = {},
): OrganizationGroupSummary {
  return {
    createdAt: "2026-05-20T12:00:00.000Z",
    currentState: null,
    groupId: "group-1",
    isBuiltin: false,
    name: "Editors",
    nameUnreadable: false,
    organizationId: "org-1",
    ...overrides,
  };
}

export function makeDirectoryUser(
  overrides: Partial<OrganizationDirectoryUser> = {},
): OrganizationDirectoryUser {
  return {
    createdAt: "2026-05-20T12:00:00.000Z",
    disabledAt: null,
    disabledByUserId: null,
    encapsulationKeyFingerprint: "enc",
    isPersonalOrganizationOwner: false,
    isSelf: false,
    joinedAt: "2026-05-20T12:00:00.000Z",
    leaveRequest: null,
    profileDocumentId: null,
    signingKeyFingerprint: "sig",
    status: "active",
    twoFactorRequired: false,
    updatedAt: "2026-05-20T12:00:00.000Z",
    userId: "user-bob",
    ...overrides,
  };
}
