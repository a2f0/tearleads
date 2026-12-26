import { expect } from "bun:test";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope.testFixtures";

export const DEFAULT_CONTAINER_MANIFEST_REF = {
  containerId: "container-1",
  manifestHash: "container-manifest-hash",
} as const;

const DEFAULT_DOCUMENT_ID = "550e8400-e29b-41d4-a716-446655440001";
export const DEFAULT_UPDATE_ID = "550e8400-e29b-41d4-a716-446655440111";

const DEFAULT_PRINCIPAL_ID = "550e8400-e29b-41d4-a716-446655440000";
const DEFAULT_USER_ID = "550e8400-e29b-41d4-a716-446655440001";

function createContainerKeyTarget(
  kind: "document" | "blob",
  containerId: string,
) {
  return {
    containerId,
    containerKeyEpoch: 1,
    containerKeyEpochId: "container-key-epoch-id",
    containerManifestHash: "container-manifest-hash",
    ...contentKeyEnvelopeFixture(kind),
  };
}

export function createDocumentContentKeyTarget(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    ...createContainerKeyTarget("document", DEFAULT_PRINCIPAL_ID),
    ...overrides,
  };
}

export function createDocumentContentKeyBundle(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 1,
    linkSetManifestHash: "document-link-set-hash",
    targetHash: "target-hash",
    targets: [createDocumentContentKeyTarget()],
    ...overrides,
  };
}

export function createBlobContentKeyBundle(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    contentKeyEpoch: 1,
    targetHash: "target-hash",
    targets: [
      {
        bindingId: "550e8400-e29b-41d4-a716-446655440001",
        documentId: "550e8400-e29b-41d4-a716-446655440002",
        ...createContainerKeyTarget(
          "blob",
          "550e8400-e29b-41d4-a716-446655440003",
        ),
      },
    ],
    ...overrides,
  };
}

export function createContainerMutationRequest(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  const previousRef = {
    containerId: "container-1",
    manifestHash: "previous-container-manifest-hash",
  };
  return {
    body: { eventType: "container.rekey" },
    event: { eventType: "container.rekey" },
    expectedManifestHash: "container-manifest-hash",
    keyEpoch: { id: "container-key-epoch-id" },
    keyring: null,
    manifest: { objectKind: "container" },
    predecessorBridge: null,
    previousContainerPathRefs: [previousRef],
    previousManifestRef: previousRef,
    principalPolicyRefs: [],
    wraps: [{ containerKeyEpochId: "container-key-epoch-id" }],
    ...overrides,
  };
}

export function createDocumentSyncOutgoingUpdate(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    dependencyVersionVector: "{}",
    encryptedData: "ciphertext",
    id: DEFAULT_UPDATE_ID,
    partialEndVersionVector: '{"actor":1}',
    partialStartVersionVector: "{}",
    plaintextHash: "plaintext-hash",
    writeHeader: { updateId: DEFAULT_UPDATE_ID },
    ...overrides,
  };
}

export function createDocumentSyncRequest(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    authorizingContainerPathRefs: [[DEFAULT_CONTAINER_MANIFEST_REF]],
    contentKeyEpoch: 1,
    expectedLinkSetManifestHash: "document-link-set-hash",
    expectedTargetHash: "target-hash",
    localVersionVector: null,
    outgoingUpdates: [createDocumentSyncOutgoingUpdate()],
    supportsPullPagination: true,
    ...overrides,
  };
}

export function createDocumentLinkRequestBase(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    body: { documentId: DEFAULT_DOCUMENT_ID },
    contentKeyBundle: createDocumentContentKeyBundle(),
    event: { eventType: "document.link" },
    expectedManifestHash: "manifest-hash",
    targetContainerPathRefs: [DEFAULT_CONTAINER_MANIFEST_REF],
    ...overrides,
  };
}

const PRINCIPAL_KEY_FIELDS = {
  encapsulationPublicKey: "public-key",
  externalAuthority: null,
  keyEpoch: 1,
  keyFingerprint: "fingerprint",
  prevStateHash: null,
  version: 1,
} as const;

const PRINCIPAL_ROOT_FIELDS = {
  grantCount: 0,
  grantRoot: "grant-root",
  memberCount: 1,
  memberEnvelopesRoot: "member-envelopes-root",
  membershipMode: "projection",
  membershipRoot: "root",
  payloadCiphertextHash: "ciphertext-hash",
  projectionRoot: "projection-root",
} as const;

function createPrincipalSignerFields(signerUserId: string) {
  return {
    signature: "signature",
    signedAt: new Date().toISOString(),
    signerDeviceId: "root",
    signerUserId,
    signerUserKeyFingerprint: "policy-key-fingerprint-1",
  };
}

export function createPrincipalPolicyRequest(
  options: {
    readonly principalId?: string;
    readonly principalType?: "group" | "organization";
    readonly role?: "admin" | "member";
    readonly signerUserId?: string;
  } = {},
) {
  const principalId = options.principalId ?? DEFAULT_PRINCIPAL_ID;
  const principalType = options.principalType ?? "group";
  const role = options.role ?? "member";
  const signerUserId = options.signerUserId ?? DEFAULT_USER_ID;
  return {
    encryptedPayload: { ciphertext: "ciphertext" },
    grants: [],
    memberEnvelopes: [
      {
        kemCipherText: "cipher",
        memberKeyFingerprint: "fingerprint",
        userDeviceStateHash: "b".repeat(64),
        userId: signerUserId,
        userKeyEpoch: 1,
        wrappedKey: "wrapped",
      },
    ],
    projection: [
      {
        identityBundleFingerprint: "a".repeat(64),
        role,
        userId: signerUserId,
      },
    ],
    state: {
      ...PRINCIPAL_KEY_FIELDS,
      ...PRINCIPAL_ROOT_FIELDS,
      ...createPrincipalSignerFields(signerUserId),
      principalId,
      principalType,
    },
  };
}

export function expectRejectedMutations(
  guard: (value: unknown) => boolean,
  base: Readonly<Record<string, unknown>>,
  invalidOverrides: readonly Readonly<Record<string, unknown>>[],
  includeNull = true,
): void {
  for (const override of invalidOverrides) {
    expect(guard({ ...base, ...override })).toBe(false);
  }
  if (includeNull) {
    expect(guard(null)).toBe(false);
  }
}

export function expectDocumentVersionVectorRules(
  guard: (value: unknown) => boolean,
  validRequest: Readonly<Record<string, unknown>>,
): void {
  const { documentVersionVector: _version, ...withoutVersion } = validRequest;
  expect(guard(withoutVersion)).toBe(false);
  expect(guard({ ...validRequest, documentVersionVector: "" })).toBe(false);
}

export function expectProcessedCursorRules(
  guard: (value: unknown) => boolean,
  validRequest: Readonly<Record<string, unknown>>,
): void {
  expect(
    guard({
      ...validRequest,
      processedThroughUpdateId: "550e8400-e29b-41d4-a716-446655440005",
    }),
  ).toBe(true);
  expect(
    guard({
      ...validRequest,
      processedThroughUpdateId: "not-an-update-id",
    }),
  ).toBe(false);
}
