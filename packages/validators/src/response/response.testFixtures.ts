import { expect } from "bun:test";

const DEFAULT_TIMESTAMP = "2026-07-01T00:00:00.000Z";
const DEFAULT_PERIOD_END = "2026-08-01T00:00:00.000Z";

export function expectSchemaPreservesIdentity(
  schema: {
    safeParse(value: unknown): { readonly success: boolean; data?: unknown };
  },
  value: unknown,
  guard?: (input: unknown) => boolean,
): void {
  const result = schema.safeParse(value);
  expect(result.success).toBe(true);
  if (result.success) {
    expect(result.data).toBe(value);
  }
  if (guard !== undefined) {
    expect(guard(value)).toBe(true);
  }
}

export function createOrganizationBillingResponseFixture(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    activeMemberCount: 2,
    assignedSeatCount: 2,
    assignedUserIds: ["user-1", "user-2"],
    canCancelDirectly: false,
    currentPeriodEndsAt: DEFAULT_PERIOD_END,
    currentPeriodStartsAt: DEFAULT_TIMESTAMP,
    currentUserHasSyncSeat: true,
    disabledAt: null,
    organizationId: "org-1",
    pendingSeatCount: null,
    provider: "revenuecat",
    purgeAfter: null,
    seatCount: 2,
    status: "active",
    subscriptionSource: null,
    trialEndsAt: null,
    ...overrides,
  };
}

export function createPrincipalStateResponseFixture() {
  return {
    createdAt: DEFAULT_TIMESTAMP,
    encapsulationPublicKey: "public-key",
    externalAuthority: null,
    grantCount: 0,
    grantRoot: "grant-root",
    keyEpoch: 1,
    keyFingerprint: "fingerprint",
    memberCount: 1,
    memberEnvelopesRoot: "member-envelopes-root",
    membershipMode: "projection",
    membershipRoot: "root",
    payloadCiphertextHash: "ciphertext-hash",
    prevStateHash: null,
    principalId: "group-123",
    principalType: "group",
    projectionRoot: "projection-root",
    signature: "signature",
    signedAt: DEFAULT_TIMESTAMP,
    signerDeviceId: "root",
    signerUserId: "user-1",
    signerUserKeyFingerprint: "policy-key-fingerprint-1",
    stateHash: "state-hash",
    version: 1,
  };
}

export function createPrincipalMemberEnvelopesResponseFixture(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    envelopes: [],
    epoch: 1,
    principalId: "group-123",
    principalType: "group",
    stateHash: "state-hash",
    ...overrides,
  };
}

export function createOrganizationDirectoryUserFixture(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    createdAt: DEFAULT_TIMESTAMP,
    disabledAt: null,
    disabledByUserId: null,
    encapsulationKeyFingerprint: "encapsulation-fingerprint",
    isPersonalOrganizationOwner: false,
    isSelf: true,
    joinedAt: DEFAULT_TIMESTAMP,
    leaveRequest: null,
    profileDocumentId: null,
    signingKeyFingerprint: "signing-fingerprint",
    status: "active",
    twoFactorRequired: false,
    updatedAt: DEFAULT_TIMESTAMP,
    userId: "user-1",
    ...overrides,
  };
}

export function createOrganizationContainerGrantFixture() {
  return {
    accessLevel: "admin",
    containerId: "container-1",
    createdAt: DEFAULT_TIMESTAMP,
    depth: 0,
    groupId: "group-1",
    groupName: "Admins",
    isBuiltin: true,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "access-state-hash",
    metadataDocumentId: "metadata-document-1",
    parentId: null,
    signingKeyFingerprint: null,
    subjectId: "group-1",
    subjectType: "group",
    updatedAt: DEFAULT_TIMESTAMP,
    userId: null,
  };
}
