import { bytesToBase64 } from "@tearleads/encoding";
import type {
  ContainerCreateWithMetadataDocumentRequest,
  ContainerMutationRequest,
  CreateOrganizationGroupRequest,
  DocumentCreateRequest,
  DocumentLinkSetMutationRequest,
  DocumentPurgeRequest,
  DocumentSyncRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerMutationResponse,
  ContainerWriterProjectionResponse,
  DocumentCreateResponse,
  DocumentLinkSetMutationResponse,
  DocumentPurgeResponse,
  DocumentSyncResponse,
  DocumentWriterProjectionResponse,
  PrincipalPolicyBundleResponse,
  UserIdentityResponse,
} from "@tearleads/validators/response";
import { ML_DSA87_SIGNATURE_BYTES } from "@tearleads/validators/util";

const CANONICAL_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const FALLBACK_POP_USER_ID = "550e8400-e29b-41d4-a716-446655440001";
const MOCK_ROOT_IDENTITY_POP_SIGNATURE = bytesToBase64(
  new Uint8Array(ML_DSA87_SIGNATURE_BYTES).fill(4),
);

export function createContainerMutationRequest(): ContainerMutationRequest {
  return {
    event: { eventType: "container.create" },
    body: { eventType: "container.create" },
    expectedManifestHash: "manifest-hash",
    keyEpoch: { containerKeyEpochId: "container-key-epoch-id" },
    predecessorBridge: null,
    keyring: null,
    principalPolicyRefs: [],
    wraps: [],
  };
}

export function createContainerCreateWithMetadataDocumentRequest(): ContainerCreateWithMetadataDocumentRequest {
  return {
    container: createContainerMutationRequest(),
    metadataDocument: createDocumentCreateRequest(),
  };
}

function createContainerManifestBundle(): ContainerWriterProjectionResponse["path"][number] {
  return {
    event: {
      event: { eventType: "container.create" },
      body: { eventType: "container.create" },
      eventHash: "container-event-hash",
    },
    manifest: { objectId: "container-1", objectKind: "container" },
    manifestHash: "container-manifest-hash",
    state: { containerId: "container-1" },
  };
}

function createContainerKek(): ContainerWriterProjectionResponse["containerKeks"][number] {
  return {
    containerId: "container-1",
    accessManifestHash: "container-manifest-hash",
    containerKeyEpochId: "container-key-epoch-id",
    containerKeyEpoch: 1,
    keyring: null,
    keyEpoch: {
      containerId: "container-1",
      containerKeyEpochId: "container-key-epoch-id",
    },
    keyEpochHash: "key-epoch-hash",
    keyTargetHash: "key-target-hash",
    containerManifestHistory: [],
    parentContainerKeyEpochId: null,
    recipientTargets: [{ recipientKind: "user" }],
    wraps: [{ containerKeyEpochId: "container-key-epoch-id" }],
  };
}

export function createContainerMutationResponse(): ContainerMutationResponse {
  return {
    bundleDigest: "b".repeat(64),
    containerId: "container-1",
    createdAt: "2026-05-06T18:00:00.000Z",
    eventHash: "container-event-hash",
    organizationId: "organization-1",
    parentId: "parent-1",
    updatedAt: "2026-05-06T18:00:00.000Z",
    manifestHead: {
      epoch: 1,
      manifestHash: "container-manifest-hash",
    },
    containerKek: {
      containerKeyEpochId: "container-key-epoch-id",
      containerKeyEpoch: 1,
      keyEpochHash: "key-epoch-hash",
      keyringHash: null,
      keyTargetHash: "key-target-hash",
      parentContainerKeyEpochId: null,
    },
  };
}

export function createContainerWriterProjectionResponse(): ContainerWriterProjectionResponse {
  const mutationResponse = createContainerMutationResponse();

  return {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    containerId: mutationResponse.containerId,
    organizationId: mutationResponse.organizationId,
    path: [createContainerManifestBundle()],
    containerKeks: [createContainerKek()],
  };
}

function createDocumentLinkRequestBase() {
  return {
    event: { eventType: "document.link" },
    body: { eventType: "document.link" },
    expectedManifestHash: "document-manifest-hash",
    targetContainerPathRefs: [
      { containerId: "container-1", manifestHash: "container-manifest-hash" },
    ],
    contentKeyBundle: {
      contentKeyCommitment: "c".repeat(64),
      contentKeyEpoch: 1,
      linkSetManifestHash: "document-manifest-hash",
      targetHash: "target-hash",
      targets: [
        {
          containerId: "container-1",
          containerManifestHash: "container-manifest-hash",
          containerKeyEpochId: "container-key-epoch-id",
          containerKeyEpoch: 1,
          wrappedKey: "wrapped-key",
          wrappingMetadata: { alg: "test" },
        },
      ],
    },
  };
}

export function createDocumentLinkSetMutationRequest(): DocumentLinkSetMutationRequest {
  return {
    ...createDocumentLinkRequestBase(),
    authorizingContainerPathRefs: [
      [{ containerId: "container-1", manifestHash: "container-manifest-hash" }],
    ],
  };
}

export function createDocumentPurgeRequest(): DocumentPurgeRequest {
  return {
    authorizingContainerPathRefs: [
      { containerId: "container-1", manifestHash: "container-manifest-hash" },
    ],
    body: { eventType: "document.purge" },
    event: { eventType: "document.purge" },
  };
}

export function createDocumentPurgeResponse(): DocumentPurgeResponse {
  const authorizingContainer = createContainerManifestBundle();
  return {
    authorizingContainerPath: [authorizingContainer],
    documentContainerManifestHistory: [],
    documentId: "document-1",
    documentManifest: {
      event: {
        body: { eventType: "document.link" },
        event: { eventType: "document.link" },
        eventHash: "document-link-event-hash",
      },
      manifest: { objectId: "document-1", objectKind: "document" },
      manifestHash: "document-manifest-hash",
      state: { documentId: "document-1" },
    },
    documentManifestContainerPaths: [],
    documentManifestPredecessors: [],
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    purgeEvent: {
      body: { eventType: "document.purge" },
      event: { eventType: "document.purge" },
      eventHash: "document-purge-event-hash",
    },
    purgedAt: "2026-07-14T12:00:00.000Z",
    reclaimedBlobStorageKeys: [],
  };
}

/** A link-set acknowledgement plus the material the client rebuilds. */
export type DocumentLinkSetMutationFixture = DocumentLinkSetMutationResponse & {
  readonly accessManifest: DocumentWriterProjectionResponse["documentManifest"];
  readonly contentKeyBundle: DocumentWriterProjectionResponse["contentKeyBundle"];
  readonly documentKekTargets: DocumentWriterProjectionResponse["documentKekTargets"];
};

export function createDocumentLinkSetMutationResponse(): DocumentLinkSetMutationFixture {
  return {
    bundleDigest: "b".repeat(64),
    id: "document-1",
    contentKeyEpoch: 1,
    eventHash: "document-event-hash",
    manifestHash: "document-manifest-hash",
    targetHash: "target-hash",
    accessManifest: {
      event: {
        event: { eventType: "document.link" },
        body: { eventType: "document.link" },
        eventHash: "document-event-hash",
      },
      manifest: { objectId: "document-1", objectKind: "document" },
      manifestHash: "document-manifest-hash",
      state: { documentId: "document-1" },
    },
    contentKeyBundle: {
      documentId: "document-1",
      contentKeyCommitment: "c".repeat(64),
      contentKeyEpoch: 1,
      linkSetManifestHash: "document-manifest-hash",
      predecessorBridge: null,
      sealedKeyring: null,
      signedBundle: {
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
        version: 1,
      },
      targetHash: "target-hash",
      targets: [
        {
          containerId: "container-1",
          containerManifestHash: "container-manifest-hash",
          containerKeyEpochId: "container-key-epoch-id",
          containerKeyEpoch: 1,
          wrappedKey: "wrapped-key",
          wrappingMetadata: { alg: "test" },
        },
      ],
    },
    documentKekTargets: {
      documentId: "document-1",
      linkSetManifestHash: "document-manifest-hash",
      linkedContainerManifestHashes: ["container-manifest-hash"],
      linkedContainerKeyEpochIds: ["container-key-epoch-id"],
      targets: [
        {
          containerId: "container-1",
          containerManifestHash: "container-manifest-hash",
          containerKeyEpochId: "container-key-epoch-id",
          containerKeyEpoch: 1,
        },
      ],
      documentKeyTargetHash: "target-hash",
    },
  };
}

export function createDocumentCreateRequest(): DocumentCreateRequest {
  return createDocumentLinkRequestBase();
}

export function createDocumentCreateResponse(): DocumentCreateResponse &
  DocumentLinkSetMutationFixture {
  return {
    ...createDocumentLinkSetMutationResponse(),
    createdAt: "2026-04-28T00:00:00.000Z",
  };
}

export function createContainerCreateWithMetadataDocumentResponse(): ContainerCreateWithMetadataDocumentResponse {
  return {
    container: createContainerMutationResponse(),
    metadataDocument: createDocumentCreateResponse(),
  };
}

export function createPrincipalPolicyBundleResponse(): PrincipalPolicyBundleResponse {
  return {
    currentState: {
      principalType: "group",
      principalId: "group-1",
      version: 1,
      prevStateHash: null,
      keyEpoch: 2,
      encapsulationPublicKey: "principal-public-key",
      keyFingerprint: "principal-key-fingerprint",
      grantCount: 0,
      grantRoot: "grant-root",
      membershipMode: "projection",
      membershipRoot: "membership-root",
      memberEnvelopesRoot: "member-envelopes-root",
      projectionRoot: "projection-root",
      payloadCiphertextHash: "payload-ciphertext-hash",
      externalAuthority: null,
      memberCount: 1,
      signedAt: "2026-06-21T12:00:00.000Z",
      signerDeviceId: "root",
      signerUserId: "user-1",
      signerUserKeyFingerprint: "signer-key-fingerprint",
      signature: "signature",
      stateHash: "state-hash",
      createdAt: "2026-06-21T12:00:00.000Z",
    },
    currentPayload: {
      ciphertext: "ciphertext",
    },
    currentProjection: [
      {
        identityBundleFingerprint: "a".repeat(64),
        userId: "user-1",
        role: "admin",
      },
    ],
    currentGrants: [],
    currentMemberEnvelopes: {
      principalType: "group",
      principalId: "group-1",
      stateHash: "state-hash",
      epoch: 2,
      envelopes: [],
    },
    previousStates: [],
  };
}

export function createDocumentSyncRequest(): DocumentSyncRequest {
  return {
    contentKeyEpoch: 1,
    expectedLinkSetManifestHash: "document-manifest-hash",
    expectedTargetHash: "target-hash",
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  };
}

export function createDocumentSyncResponse(): DocumentSyncResponse {
  const mutationResponse = createDocumentLinkSetMutationResponse();

  return {
    acceptedOutgoingUpdateIds: [],
    commitLsn: "0/16B6C50",
    commitLsnMode: "tracked",
    contentKeyBundles: [],
    documentId: mutationResponse.id,
    pullPage: {
      hasMore: false,
      nextCursor: null,
      throughUpdateCount: 0,
      throughUpdateId: null,
    },
    updates: [],
  };
}

export function createDocumentWriterProjectionResponse(): DocumentWriterProjectionResponse {
  const mutationResponse = createDocumentLinkSetMutationResponse();

  return {
    policyEvidence: {
      organization: null,
      organizationPayloads: [],
      groups: [],
    },
    documentId: mutationResponse.id,
    documentManifest: mutationResponse.accessManifest,
    documentManifestHistory: [],
    documentManifestContainerPaths: [],
    documentContainerManifestHistory: [],
    documentKekTargets: mutationResponse.documentKekTargets,
    contentKeyBundle: mutationResponse.contentKeyBundle,
    authorizingContainerPaths: [createContainerWriterProjectionResponse()],
  };
}

export function createPrincipalPolicyRequest(): PutPrincipalPolicyRequest {
  return {
    state: {
      principalType: "group",
      principalId: "550e8400-e29b-41d4-a716-446655440001",
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: "public-key",
      keyFingerprint: "key-fingerprint",
      grantCount: 0,
      grantRoot: "grant-root",
      membershipMode: "projection",
      membershipRoot: "membership-root",
      memberEnvelopesRoot: "member-envelopes-root",
      projectionRoot: "projection-root",
      payloadCiphertextHash: "ciphertext-hash",
      externalAuthority: null,
      memberCount: 1,
      signedAt: "2026-05-12T12:00:00.000Z",
      signerDeviceId: "root",
      signerUserId: "550e8400-e29b-41d4-a716-446655440002",
      signerUserKeyFingerprint: "signing-fingerprint",
      signature: "signature",
    },
    encryptedPayload: {
      ciphertext: "ciphertext",
    },
    projection: [
      {
        identityBundleFingerprint: "a".repeat(64),
        userId: "550e8400-e29b-41d4-a716-446655440002",
        role: "admin",
      },
    ],
    grants: [],
    memberEnvelopes: [
      {
        userId: "550e8400-e29b-41d4-a716-446655440002",
        userDeviceStateHash: "a".repeat(64),
        userKeyEpoch: 1,
        memberKeyFingerprint: "member-fingerprint",
        kemCipherText: "kem-ciphertext",
        wrappedKey: "wrapped-key",
      },
    ],
  };
}

export function createOrganizationGroupRequest(): CreateOrganizationGroupRequest {
  const policyRequest = createPrincipalPolicyRequest();

  return {
    groupId: policyRequest.state.principalId,
    initialGroupPolicy: policyRequest,
  };
}

export function createUserIdentityResponse(
  userId: string,
): UserIdentityResponse {
  return {
    encapsulationKeyFingerprint: "b".repeat(64),
    encapsulationPublicKey: "encapsulation-key",
    rootIdentityPop: {
      identityBundleFingerprint: "c".repeat(64),
      identityTrustDomain: "https://api.example.test",
      rootRecoveryKeyFingerprint: "b".repeat(64),
      rootSigningKeyFingerprint: "a".repeat(64),
      signature: MOCK_ROOT_IDENTITY_POP_SIGNATURE,
      signedAt: "2026-08-30T12:00:00.000Z",
      suite: "ml-dsa87-root-identity-pop-v1",
      userId: CANONICAL_UUID_PATTERN.test(userId)
        ? userId
        : FALLBACK_POP_USER_ID,
      version: 1,
    },
    signingKeyFingerprint: "a".repeat(64),
    signingPublicKey: "signing-key",
    userId,
  };
}

export {
  createBlobAttachmentBindRequest,
  createBlobAttachmentBindResponse,
  createBlobAttachmentDetachRequest,
  createBlobAttachmentSummary,
} from "./blobTestFactories";
