import { APP_DOCUMENT_PROJECTOR_DEFINITIONS } from "@tearleads/app-domain/document-types/projectors";
import {
  createDocumentsWorkflowRuntime,
  createDomainScope,
  createMemoryBlobStore,
  type DocumentRecord,
  type DocumentSummary,
  type DocumentsRuntime,
  type LocalAttachmentRecord,
  type PendingAttachmentRecord,
  type QueuedPendingUpdateRecord,
} from "@tearleads/client-sdk";
import {
  computeAccessEventHash,
  computeBlobAccessManifestHash,
  computeWriteHeaderHash,
  deriveDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  createContainerParentLaneBatchMock,
  createContainerWriterProjectionFixture,
  createMockApiClient,
} from "@tearleads/test-utils";
import type {
  BlobAttachmentBindRequest,
  DocumentCreateRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import type {
  AccessManifestBundleWireResponse,
  ContainerWriterProjectionResponse,
  DocumentContentKeyBundleResponse,
  DocumentCreateResponse,
  DocumentKekTargetsResponse,
  DocumentSyncResponse,
  ListContainersResponse,
} from "@tearleads/validators/response";
import { emptyDatabaseExecSql } from "../emptyDatabaseExecSql";
import { assertAccessEvent, assertWriteHeader } from "../keyingAssertions";
import { createTestRuntimeTrustedUserIdentityResolver } from "../trustedUserIdentity";

export interface StoredDocumentsState {
  document: DocumentRecord | null;
  documentSummaries: DocumentSummary[];
  localAttachments: LocalAttachmentRecord[];
  pendingAttachments: PendingAttachmentRecord[];
  pendingUpdates: QueuedPendingUpdateRecord[];
}

export type DocumentsRuntimeInput = Parameters<
  typeof createDocumentsWorkflowRuntime
>[0];
export type DocumentsTestRuntime = DocumentsRuntime;
type DocumentsRuntimeInputOverrides = {
  apiClient?: DocumentsRuntimeInput["apiClient"];
  auth?: Partial<DocumentsRuntimeInput["auth"]>;
  crypto?: Partial<DocumentsRuntimeInput["crypto"]>;
  infra?: Partial<DocumentsRuntimeInput["infra"]>;
  resolveTrustedUserIdentity?: DocumentsRuntimeInput["resolveTrustedUserIdentity"];
  state?: Partial<DocumentsRuntimeInput["state"]>;
  util?: Partial<DocumentsRuntimeInput["util"]>;
};

export interface PendingUpdateLengthRow {
  update_data_length: number | string | null;
}

export interface ProjectionLengthRow {
  text_length: number | string | null;
}

export function createListedContainers(
  containerId: string,
  metadataAccessStateHash = `${containerId}-access-state-hash-1`,
  organizationId = "org-1",
): ListContainersResponse {
  const updatedAt = "2026-05-05T00:00:00.000Z";
  return {
    hasMore: false,
    items: [
      {
        createdAt: updatedAt,
        depth: 0,
        effectiveAccessLevel: "admin",
        id: containerId,
        metadataAccessEpoch: 1,
        metadataAccessStateHash,
        metadataDocumentId: `metadata-${containerId}`,
        metadataReferencedPrincipals: [],
        metadataUpdateCount: 0,
        organizationId,
        parentId: null,
        updatedAt,
      },
    ],
    nextWatermark: { id: containerId, updatedAt },
    tombstones: [],
  };
}

export function createUnavailableDocumentsApiClient(
  containerId = "root-container",
): DocumentsRuntimeInput["apiClient"] {
  return createMockApiClient({
    bindBlobAttachment: async () => null,
    createDocument: async () => null,
    getUserIdentity: async () => null,
    getContainerWriterProjection: async () => null,
    getDocumentWriterProjection: async () => null,
    listContainerParentLanes: createContainerParentLaneBatchMock(async () =>
      createListedContainers(containerId),
    ),
    listDocumentAttachments: async () => null,
    syncDocument: async () => null,
  });
}

export function createDocumentsRuntimeInput(
  overrides: DocumentsRuntimeInputOverrides = {},
): DocumentsRuntimeInput {
  const apiClient =
    overrides.apiClient ??
    createUnavailableDocumentsApiClient("root-container");
  const auth = {
    isAuthenticated: false,
    organizationId: null,
    userId: null,
    ...overrides.auth,
  };
  const crypto = {
    encapsulationKeyPair: null,
    signingFingerprint: null,
    signingKeyPair: null,
    ...overrides.crypto,
  };
  return {
    apiClient,
    auth,
    crypto,
    infra: {
      blobStore: createMemoryBlobStore(),
      dbStatus: "ready",
      documentProjectors: APP_DOCUMENT_PROJECTOR_DEFINITIONS,
      execSql: emptyDatabaseExecSql,
      ...overrides.infra,
    },
    resolveTrustedUserIdentity:
      overrides.resolveTrustedUserIdentity ??
      createTestRuntimeTrustedUserIdentityResolver({
        encapsulationPublicKey: crypto.encapsulationKeyPair?.publicKey ?? null,
        loadRemoteIdentity: (userId) => apiClient.getUserIdentity(userId),
        localUserId: auth.userId,
        signingKeyFingerprint: crypto.signingFingerprint,
        signingPublicKey: crypto.signingKeyPair?.signingPublicKey ?? null,
      }),
    state: {
      containerId: "root-container",
      domainScope: createDomainScope(),
      events: [],
      online: false,
      ...overrides.state,
    },
    util: {
      log: () => {},
      reportSecurityIncident: async () => undefined,
      ...overrides.util,
    },
  };
}

export function createDocumentsTestRuntime(
  input: DocumentsRuntimeInput,
): DocumentsTestRuntime {
  return createDocumentsWorkflowRuntime(input);
}

export function cloneDocumentsTestRuntime(
  runtime: DocumentsTestRuntime,
  overrides: DocumentsRuntimeInputOverrides,
): DocumentsTestRuntime {
  return createDocumentsTestRuntime(
    createDocumentsRuntimeInput({
      apiClient: overrides.apiClient ?? runtime.apiClient,
      auth: {
        ...runtime.auth,
        ...overrides.auth,
      },
      crypto: {
        ...runtime.crypto,
        ...overrides.crypto,
      },
      infra: {
        ...runtime.infra,
        ...overrides.infra,
      },
      state: {
        ...runtime.state,
        ...overrides.state,
      },
      util: {
        ...runtime.util,
        ...overrides.util,
      },
    }),
  );
}

export async function createDocumentContainerProjection(input: {
  containerId: string;
  encapsulationPublicKey: Uint8Array;
  organizationId?: string;
  signerKeyFingerprint: string;
  signerPrivateKey: Uint8Array;
  userId: string;
}): Promise<ContainerWriterProjectionResponse> {
  return createContainerWriterProjectionFixture({
    containerId: input.containerId,
    encapsulationPublicKey: input.encapsulationPublicKey,
    organizationId: input.organizationId ?? "organization-1",
    signerKeyFingerprint: input.signerKeyFingerprint,
    signerPrivateKey: input.signerPrivateKey,
    userId: input.userId,
  });
}

/**
 * A create acknowledgement plus the committed material a client rebuilds
 * from its plan, which the mock server keeps to answer later reads.
 */
export type StoredDocumentFixture = DocumentCreateResponse & {
  readonly accessManifest: AccessManifestBundleWireResponse;
  readonly contentKeyBundle: DocumentContentKeyBundleResponse;
  readonly documentKekTargets: DocumentKekTargetsResponse;
};

export async function createDocumentCreateResponse(
  request: DocumentCreateRequest,
): Promise<StoredDocumentFixture> {
  const body = request.body as Record<string, unknown>;
  const documentId = String(Reflect.get(request.event, "objectId"));
  const event = assertAccessEvent(request.event, "document create event");
  const eventHash = await computeAccessEventHash(event);
  const linkedContainerId = String(Reflect.get(body, "containerId"));
  const targets = request.contentKeyBundle.targets.map((target) => ({
    containerId: target.containerId,
    containerManifestHash: target.containerManifestHash,
    containerKeyEpochId: target.containerKeyEpochId,
    containerKeyEpoch: target.containerKeyEpoch,
  }));

  return {
    bundleDigest: "b".repeat(64),
    id: documentId,
    createdAt: "2026-04-27T00:00:00.000Z",
    contentKeyEpoch: request.contentKeyBundle.contentKeyEpoch,
    eventHash,
    manifestHash: request.expectedManifestHash,
    targetHash: request.contentKeyBundle.targetHash,
    accessManifest: {
      event: { event: { ...event }, body, eventHash },
      // The request carries only the hash; derive the initial manifest as
      // the API does.
      ...(await initialLinkSetBundleParts({
        documentId,
        eventHash,
        linkedContainerId,
        organizationId: event.organizationId,
      })),
      manifestHash: request.expectedManifestHash,
    },
    contentKeyBundle: {
      documentId,
      contentKeyCommitment: request.contentKeyBundle.contentKeyCommitment,
      contentKeyEpoch: request.contentKeyBundle.contentKeyEpoch,
      linkSetManifestHash: request.contentKeyBundle.linkSetManifestHash,
      predecessorBridge: request.contentKeyBundle.predecessorBridge ?? null,
      sealedKeyring: request.contentKeyBundle.sealedKeyring ?? null,
      signedBundle: (() => {
        if (!request.contentKeyBundle.signedBundle) {
          throw new Error("Expected signedBundle on DocumentCreateRequest");
        }
        return request.contentKeyBundle.signedBundle;
      })(),
      targetHash: request.contentKeyBundle.targetHash,
      targets: request.contentKeyBundle.targets,
    },
    documentKekTargets: {
      documentId,
      linkSetManifestHash: request.expectedManifestHash,
      linkedContainerManifestHashes: targets.map(
        (target) => target.containerManifestHash,
      ),
      linkedContainerKeyEpochIds: targets.map(
        (target) => target.containerKeyEpochId,
      ),
      targets,
      documentKeyTargetHash: request.contentKeyBundle.targetHash,
    },
  };
}

export async function createDocumentSyncResponse(input: {
  request: DocumentSyncRequest;
  storedDocument: StoredDocumentFixture;
  commitLsn: string;
}): Promise<DocumentSyncResponse> {
  const updates = await Promise.all(
    input.request.outgoingUpdates.map(async (update) => {
      const writeHeader = assertWriteHeader(
        update.writeHeader,
        "document sync write header",
      );
      return {
        accessEpoch: 1,
        id: update.id,
        authorizationTargets: (
          input.request.contentKeyBundle ??
          input.storedDocument.contentKeyBundle
        ).targets.map(
          ({
            containerId,
            containerKeyEpoch,
            containerKeyEpochId,
            containerManifestHash,
          }) => ({
            containerId,
            containerKeyEpoch,
            containerKeyEpochId,
            containerManifestHash,
          }),
        ),
        documentId: input.storedDocument.id,
        authorFingerprint: writeHeader.writerKeyFingerprint,
        encryptedData: update.encryptedData,
        partialStartVersionVector: update.partialStartVersionVector,
        partialEndVersionVector: update.partialEndVersionVector,
        dependencyVersionVector: update.dependencyVersionVector,
        plaintextHash: update.plaintextHash,
        createdAt: "2026-04-27T00:00:00.000Z",
        writeHeader: update.writeHeader,
      };
    }),
  );

  return {
    acceptedOutgoingUpdateIds: input.request.outgoingUpdates.map(
      (update) => update.id,
    ),
    commitLsn: input.commitLsn,
    commitLsnMode: "tracked",
    contentKeyBundles: [],
    documentId: input.storedDocument.id,
    pullPage: {
      hasMore: false,
      nextCursor: null,
      throughUpdateCount: 0,
      throughUpdateId: null,
    },
    updates,
  };
}

function uniqueSortedStrings(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export async function createDocumentAttachmentBindResponse(input: {
  blobId: string;
  // The bind request no longer echoes the document link-set manifest (the server
  // resolves it from its own store), so callers pass the document's current
  // manifest explicitly for the projection this fixture builds.
  documentManifest: AccessManifestBundleWireResponse;
  request: BlobAttachmentBindRequest;
}) {
  const body = input.request.body as Record<string, unknown>;
  const bindingId = String(Reflect.get(body, "bindingId"));
  const documentId = String(Reflect.get(body, "documentId"));
  const slotId = String(Reflect.get(body, "slotId"));
  const writeHeader = assertWriteHeader(
    input.request.stagedBlob?.writeHeader,
    "staged blob write header",
  );
  const event = assertAccessEvent(
    input.request.event,
    "blob attachment bind event",
  );
  const targets = input.request.contentKeyBundle.targets.map((target) => ({
    bindingId: target.bindingId,
    documentId: target.documentId,
    containerId: target.containerId,
    containerManifestHash: target.containerManifestHash,
    containerKeyEpochId: target.containerKeyEpochId,
    containerKeyEpoch: target.containerKeyEpoch,
  }));
  const organizationId = String(
    Reflect.get(input.documentManifest.state, "organizationId"),
  );
  const linkedContainerManifestHashes = uniqueSortedStrings(
    targets.map((target) => target.containerManifestHash),
  );
  const linkedContainerKeyEpochIds = uniqueSortedStrings(
    targets.map((target) => target.containerKeyEpochId),
  );
  const blobKekTargets = {
    blobId: input.blobId,
    organizationId,
    activeBindingIds: [bindingId],
    documentManifestHashes: [input.documentManifest.manifestHash],
    linkedContainerManifestHashes,
    linkedContainerKeyEpochIds,
    targets,
    blobKeyTargetHash: input.request.contentKeyBundle.targetHash,
    blobAccessManifestHash: await computeBlobAccessManifestHash({
      version: 1,
      blobId: input.blobId,
      organizationId,
      activeBindingIds: [bindingId],
      documentManifestHashes: [input.documentManifest.manifestHash],
      linkedContainerManifestHashes,
      linkedContainerKeyEpochIds,
      blobKeyTargetHash: input.request.contentKeyBundle.targetHash,
    }),
  };

  const eventHash = await computeAccessEventHash(event);
  return {
    bindingEvent: {
      body: input.request.body,
      event: input.request.event,
      eventHash,
    },
    bindingId,
    blobAccessManifestHash: blobKekTargets.blobAccessManifestHash,
    blobId: input.blobId,
    blobKeyTargetHash: blobKekTargets.blobKeyTargetHash,
    contentKeyEpoch: input.request.contentKeyBundle.contentKeyEpoch,
    documentId,
    eventHash,
    documentManifestHash: input.documentManifest.manifestHash,
    previousBindingId:
      typeof Reflect.get(body, "expectedBindingId") === "string"
        ? String(Reflect.get(body, "expectedBindingId"))
        : null,
    slotId,
    contentKeyBundle: {
      blobId: input.blobId,
      contentKeyEpoch: input.request.contentKeyBundle.contentKeyEpoch,
      targetHash: input.request.contentKeyBundle.targetHash,
      targets: input.request.contentKeyBundle.targets,
    },
    blobKekTargets,
    writeAuthorization: blobKekTargets,
    writeHeader: { ...writeHeader },
    writeHeaderHash: await computeWriteHeaderHash(writeHeader),
  };
}

export interface DocumentRuntimePatch {
  apiClient: DocumentsRuntimeInput["apiClient"];
  organizationId: string;
  signingFingerprint: string;
  signingKeyPair: NonNullable<
    DocumentsRuntimeInput["crypto"]["signingKeyPair"]
  >;
  userId: string;
}

async function initialLinkSetBundleParts(input: {
  readonly documentId: string;
  readonly eventHash: string;
  readonly linkedContainerId: string;
  readonly organizationId: string;
}) {
  const state = {
    version: 1 as const,
    documentId: input.documentId,
    organizationId: input.organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash: input.eventHash,
    linkedContainerIds: [input.linkedContainerId],
  };
  return {
    manifest: { ...(await deriveDocumentLinkSetManifest(state)) },
    state,
  };
}
