import { contentKeyEnvelopeFixture } from "../../contentKeyEnvelope.testFixtures";

export const SYNC_PATH = "/documents/{documentId}/sync";
const UPDATE_ID = "550e8400-e29b-41d4-a716-446655440111";
const DEFAULT_TIMESTAMP = "2026-08-06T00:00:00.000Z";

export function jsonRoundTrip(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function createEmptyPolicyEvidence() {
  return {
    groups: [],
    organization: null,
    organizationPayloads: [],
  };
}

function createSyncUpdateBody() {
  return {
    dependencyVersionVector: "{}",
    encryptedData: "ciphertext",
    futureUpdateField: true,
    id: UPDATE_ID,
    partialEndVersionVector: '{"actor":1}',
    partialStartVersionVector: "{}",
    plaintextHash: "plaintext-hash",
    writeHeader: { updateId: UPDATE_ID },
  };
}

function createEmptyLanePageResponse(laneId: string) {
  return {
    results: [
      {
        laneId,
        page: {
          hasMore: false,
          items: [],
          nextWatermark: null,
          tombstones: [],
        },
      },
    ],
  };
}

export function createAccessManifestBundle(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    event: {
      body: { eventType: "container.create" },
      event: { signature: "signed-event" },
      eventHash: "event-hash",
    },
    manifest: { containerId: "container-1" },
    manifestHash: "manifest-hash",
    state: { epoch: 1 },
    ...overrides,
  };
}

export function createContainerMutation() {
  return {
    body: { containerId: "container-1" },
    event: { signature: "signed-event" },
    expectedManifestHash: "manifest-hash",
    futureContainerMutationField: true,
    keyEpoch: { epoch: 1 },
    keyring: null,
    predecessorBridge: null,
    principalPolicyRefs: [],
    wraps: [],
  };
}

export function createContainerMutationResponse(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    bundleDigest: "b".repeat(64),
    containerId: "container-1",
    containerKek: {
      containerKeyEpoch: 1,
      containerKeyEpochId: "key-epoch-1",
      keyEpochHash: "key-epoch-hash",
      keyringHash: null,
      keyTargetHash: "key-target-hash",
      parentContainerKeyEpochId: null,
    },
    createdAt: DEFAULT_TIMESTAMP,
    eventHash: "event-hash",
    manifestHead: { epoch: 1, manifestHash: "manifest-hash" },
    organizationId: "organization-1",
    parentId: "parent-1",
    updatedAt: DEFAULT_TIMESTAMP,
    ...overrides,
  };
}

export function createContainerDeleteResponse() {
  return {
    containerId: "container-1",
    deletedAt: DEFAULT_TIMESTAMP,
  };
}

export function createContainerWithMetadataDocumentRequest() {
  return {
    container: createContainerMutation(),
    metadataDocument: {
      body: { documentId: "document-1" },
      contentKeyBundle: {
        contentKeyCommitment: "c".repeat(64),
        contentKeyEpoch: 1,
        linkSetManifestHash: "document-manifest-hash",
        targetHash: "target-hash",
        targets: [],
      },
      event: { signature: "signed-event" },
      expectedManifestHash: "document-manifest-hash",
      manifest: { documentId: "document-1" },
    },
  };
}

export function createDocumentMutationAcknowledgement(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  const contentKeyBundle = createContentKeyBundleResponse();
  return {
    bundleDigest: "b".repeat(64),
    contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
    eventHash: "document-event-hash",
    id: "document-1",
    manifestHash: contentKeyBundle.linkSetManifestHash,
    targetHash: contentKeyBundle.targetHash,
    ...overrides,
  };
}

export function createDocumentCreateResponse(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    ...createDocumentMutationAcknowledgement(),
    createdAt: DEFAULT_TIMESTAMP,
    ...overrides,
  };
}

export function createContainerWithMetadataDocumentResponse(
  overrides: {
    readonly container?: Readonly<Record<string, unknown>>;
    readonly metadataDocument?: Readonly<Record<string, unknown>>;
  } = {},
) {
  return {
    container: createContainerMutationResponse(overrides.container),
    metadataDocument: createDocumentCreateResponse(overrides.metadataDocument),
  };
}

function createContainerAuthorizationTarget() {
  return {
    containerId: "container-1",
    containerKeyEpoch: 1,
    containerKeyEpochId: "container-key-epoch-id",
    containerManifestHash: "manifest-hash",
  };
}

function createDocumentContentKeyBundleRequest() {
  return {
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 1,
    linkSetManifestHash: "link-set-hash",
    targetHash: "target-hash",
    targets: [
      {
        ...createContainerAuthorizationTarget(),
        ...contentKeyEnvelopeFixture("document"),
      },
    ],
  };
}

export function createDocumentCreateRequest() {
  return {
    body: { documentId: "document-1" },
    contentKeyBundle: createDocumentContentKeyBundleRequest(),
    event: { signature: "signed-event" },
    expectedManifestHash: "document-manifest-hash",
    futureDocumentCreateField: true,
    manifest: { documentId: "document-1" },
  };
}

export function createDocumentLinkSetMutationRequest() {
  return {
    authorizingContainerPathRefs: [
      [{ containerId: "container-1", manifestHash: "manifest-hash" }],
    ],
    body: { documentId: "document-1" },
    contentKeyBundle: createDocumentContentKeyBundleRequest(),
    event: { signature: "signed-event" },
    expectedManifestHash: "document-manifest-hash",
    futureDocumentLinkField: true,
    manifest: { documentId: "document-1" },
    targetContainerPathRefs: [
      { containerId: "container-1", manifestHash: "manifest-hash" },
    ],
  };
}

export function createDocumentLinkSetMutationResponse() {
  return createDocumentMutationAcknowledgement();
}

export function createDocumentPurgeResponse() {
  return {
    ...createDocumentPurgeProofResponse(),
    reclaimedBlobStorageKeys: ["blobs/document-1"],
  };
}

export function createDocumentPurgeProofResponse() {
  return {
    authorizingContainerPath: [createAccessManifestBundle()],
    documentContainerManifestHistory: [],
    documentId: "document-1",
    documentManifest: createAccessManifestBundle({
      manifestHash: "document-manifest-hash",
    }),
    documentManifestContainerPaths: [],
    documentManifestPredecessors: [],
    policyEvidence: createEmptyPolicyEvidence(),
    purgeEvent: {
      body: { eventType: "document.purge" },
      event: { signature: "signed-purge-event" },
      eventHash: "purge-event-hash",
    },
    purgedAt: DEFAULT_TIMESTAMP,
  };
}

export function createDocumentPurgeRequest() {
  return {
    authorizingContainerPathRefs: [
      { containerId: "container-1", manifestHash: "manifest-hash" },
    ],
    body: { eventType: "document.purge" },
    event: { signature: "signed-purge-event" },
  };
}

export function createSyncRequest() {
  return {
    authorizingContainerPathRefs: [
      [{ containerId: "container-1", manifestHash: "manifest-hash" }],
    ],
    containerRekeys: [createContainerMutation()],
    contentKeyBundle: createDocumentContentKeyBundleRequest(),
    contentKeyEpoch: 1,
    expectedLinkSetManifestHash: "link-set-hash",
    expectedTargetHash: "target-hash",
    futureRequestField: true,
    inlineRekeyCommitId: "a".repeat(64),
    localVersionVector: null,
    minLsn: "0/16B6C50",
    outgoingUpdates: [createSyncUpdateBody()],
    supportsPullPagination: true as const,
  };
}

export function createSignedDocumentContentKeyBundleFixture(
  overrides: Record<string, unknown> = {},
) {
  return {
    authorizingManifestHashes: ["b".repeat(64)],
    contentKeyCommitment: "c".repeat(64),
    contentKeyEpoch: 1,
    documentId: "document-1",
    linkSetManifestHash: "a".repeat(64),
    openingContainerManifestHashes: ["b".repeat(64)],
    organizationId: "organization-1",
    predecessorBridgeHash: null,
    sealedKeyringHash: null,
    signature: "A".repeat(16),
    signedAt: "2026-12-04T00:00:00.000Z",
    signerDeviceId: "device-1",
    signerKeyFingerprint: "d".repeat(64),
    signerUserId: "user-1",
    version: 1 as const,
    ...overrides,
  };
}

export function createContentKeyBundleResponse(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    ...createDocumentContentKeyBundleRequest(),
    documentId: "document-1",
    predecessorBridge: null,
    sealedKeyring: null,
    signedBundle: createSignedDocumentContentKeyBundleFixture(),
    ...overrides,
  };
}

export function createContainerKekFixture(
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return {
    accessManifestHash: "manifest-hash",
    containerId: "container-1",
    containerKeyEpoch: 1,
    containerKeyEpochId: "container-key-epoch-id",
    containerManifestHistory: [],
    keyEpoch: { epoch: 1 },
    keyEpochHash: "key-epoch-hash",
    keyring: null,
    keyTargetHash: "key-target-hash",
    parentContainerKeyEpochId: null,
    recipientTargets: [{ recipientKind: "user" }],
    wraps: [{ wrappedKey: "wrapped-key" }],
    ...overrides,
  };
}

export function createContainerWriterProjectionResponse() {
  return {
    containerId: "container-1",
    containerKeks: [createContainerKekFixture()],
    organizationId: "organization-1",
    path: [createAccessManifestBundle()],
    policyEvidence: createEmptyPolicyEvidence(),
  };
}

export function createContainerKekLogResponse() {
  return {
    containerId: "container-1",
    epochs: [
      {
        accessManifestHash: "manifest-hash",
        bridge: null,
        containerKeyEpoch: 1,
        containerKeyEpochId: "container-key-epoch-id",
        keyring: null,
        parentContainerKeyEpochId: null,
        wraps: [],
      },
    ],
    hasMore: false,
  };
}

export function createContainerKekLogKeyring(containerKeyEpochId: string) {
  return {
    containerId: "container-1",
    containerKeyEpochId,
    iv: "iv",
    sealed: "sealed",
    sealingSuite: "test-suite",
    version: 1,
  };
}

export function createListContainerDocumentLanesRequest() {
  return {
    lanes: [
      {
        containerId: "6f9619ff-8b86-4d01-b42d-00cf4fc964ff",
        laneId: "container-documents-0",
        watermark: null,
      },
    ],
  };
}

export function createListContainerDocumentLanesResponse() {
  return createEmptyLanePageResponse("container-documents-0");
}

export function createListContainerParentLanesRequest() {
  return {
    lanes: [
      {
        laneId: "root",
        parentId: null,
        watermark: null,
      },
    ],
  };
}

export function createListContainerParentLanesResponse() {
  return createEmptyLanePageResponse("root");
}

export function createDocumentWriterProjectionResponse() {
  return {
    authorizingContainerPaths: [createContainerWriterProjectionResponse()],
    contentKeyBundle: createContentKeyBundleResponse(),
    documentContainerManifestHistory: [],
    documentId: "document-1",
    documentKekTargets: {
      documentId: "document-1",
      documentKeyTargetHash: "target-hash",
      linkedContainerKeyEpochIds: ["container-key-epoch-id"],
      linkedContainerManifestHashes: ["manifest-hash"],
      linkSetManifestHash: "link-set-hash",
      targets: [{ containerId: "container-1" }],
    },
    documentManifest: createAccessManifestBundle(),
    documentManifestContainerPaths: [],
    documentManifestHistory: [],
    policyEvidence: createEmptyPolicyEvidence(),
  };
}

export function createSyncResponse() {
  return {
    acceptedOutgoingUpdateIds: [UPDATE_ID],
    commitLsn: null,
    commitLsnMode: "tracked" as const,
    contentKeyBundles: [],
    documentId: "document-1",
    futureResponseField: true,
    pullPage: {
      hasMore: false,
      nextCursor: null,
      throughUpdateCount: 0,
      throughUpdateId: null,
    },
    updates: [
      {
        ...createSyncUpdateBody(),
        accessEpoch: 1,
        authorizationTargets: [createContainerAuthorizationTarget()],
        authorFingerprint: "author-fingerprint",
        createdAt: "2026-07-17T00:00:00.000Z",
        documentId: "document-1",
      },
    ],
  };
}
