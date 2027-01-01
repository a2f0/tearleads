export const organizationId = "organization-1";
export const directory = {
  organizationId,
  profileDocumentId: null,
  users: [],
};
export const groups = {
  organizationId,
  memberGroupId: "member-group-1",
  groups: [
    {
      groupId: "group-1",
      organizationId,

      createdAt: "2026-07-16T00:00:00.000Z",
      isBuiltin: true,
      currentState: {
        stateHash: "group-state-1",
        version: 1,
        keyEpoch: 1,
        keyFingerprint: "group-key-fingerprint-1",
        memberCount: 1,
      },
    },
  ],
};
export const organizationPolicy = {
  organizationId,
  currentState: {
    stateHash: "organization-state-1",
    version: 1,
    keyEpoch: 1,
    keyFingerprint: "organization-key-fingerprint-1",
    memberCount: 1,
  },
};
export const grant = {
  accessLevel: "admin",
  containerId: "container-1",
  createdAt: "2026-07-16T00:00:00.000Z",
  depth: 0,
  isBuiltin: true,
  metadataAccessEpoch: 1,
  metadataAccessStateHash: "manifest-1",
  metadataDocumentId: "document-1",
  parentId: null,
  updatedAt: "2026-07-16T00:00:00.000Z",
  subjectType: "group",
  subjectId: "group-1",
  userId: null,
  signingKeyFingerprint: null,
  groupId: "group-1",
};
export const grants = { organizationId, grants: [grant] };
export const groupMemberships = {
  organizationId,
  deletedGroupIds: [],
  groups: [
    {
      groupId: "member-group-1",
      stateHash: "member-state-1",
      members: [
        {
          userId: "user-1",
          role: "admin",
        },
      ],
    },
  ],
};
