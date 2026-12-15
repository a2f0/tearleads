import {
  type createContainerContentsStore as createExplorerStore,
  defaultDocumentsPersistence,
  defaultContainerContentsPersistence as defaultExplorerPersistence,
} from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import {
  computeAccessEventHash,
  deriveDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  type ContainerMutationFixture,
  createContainerMutationResponseFromRequest,
  createContainerWriterProjectionFixture,
} from "@tearleads/test-utils";
import type {
  ContainerMutationRequest,
  DocumentCreateRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import type {
  AccessManifestBundleWireResponse,
  ContainerSummary,
  ContainerWriterProjectionResponse,
  DocumentContentKeyBundleResponse,
  DocumentCreateResponse,
  DocumentKekTargetsResponse,
  DocumentSyncResponse,
  ListContainersResponse,
} from "@tearleads/validators/response";
import { assertAccessEvent, assertWriteHeader } from "../keyingAssertions";

export type StoredDocumentFixture = DocumentCreateResponse & {
  readonly accessManifest: AccessManifestBundleWireResponse;
  readonly contentKeyBundle: DocumentContentKeyBundleResponse;
  readonly documentKekTargets: DocumentKekTargetsResponse;
};

export type ExplorerRuntime = Parameters<typeof createExplorerStore>[0];
export type TestRuntime = ExplorerRuntime & { close: () => void };
export type ExplorerRuntimePatch = Partial<ExplorerRuntime> & {
  dbStatus?: ExplorerRuntime["infra"]["dbStatus"];
  encapsulationKeyPair?: ExplorerRuntime["crypto"]["encapsulationKeyPair"];
  isAuthenticated?: ExplorerRuntime["auth"]["isAuthenticated"];
  online?: ExplorerRuntime["state"]["online"];
  organizationId?: ExplorerRuntime["auth"]["organizationId"];
  signingFingerprint?: ExplorerRuntime["crypto"]["signingFingerprint"];
  signingKeyPair?: ExplorerRuntime["crypto"]["signingKeyPair"];
  userId?: ExplorerRuntime["auth"]["userId"];
};
export type ListedContainer = ContainerSummary;
type TestContainerRecord = Parameters<
  typeof defaultExplorerPersistence.saveContainer
>[1];
type ExplorerDocumentRecord = NonNullable<
  Parameters<typeof defaultExplorerPersistence.saveContainer>[2]
>;
type TestSaveContainerOptions = Parameters<
  typeof defaultExplorerPersistence.saveContainer
>[3];
export const TEST_SYNC_TIMESTAMP = "2026-05-05T00:00:00.000Z";

export function listedContainer(
  overrides: Omit<
    ContainerSummary,
    | "createdAt"
    | "depth"
    | "effectiveAccessLevel"
    | "metadataReferencedPrincipals"
    | "metadataUpdateCount"
    | "updatedAt"
  > &
    Partial<
      Pick<
        ContainerSummary,
        | "createdAt"
        | "depth"
        | "metadataReferencedPrincipals"
        | "metadataUpdateCount"
        | "updatedAt"
      >
    >,
): ContainerSummary {
  return {
    createdAt: TEST_SYNC_TIMESTAMP,
    depth: overrides.parentId === null ? 0 : 1,
    effectiveAccessLevel: "admin",
    metadataReferencedPrincipals: [],
    // No stored metadata update: any local copy covers it.
    metadataUpdateCount: 0,
    updatedAt: TEST_SYNC_TIMESTAMP,
    ...overrides,
  };
}

export function listContainersResponse(
  items: ReadonlyArray<ContainerSummary> = [],
): ListContainersResponse {
  const lastItem = items.at(-1);
  return {
    hasMore: false,
    items: [...items],
    nextWatermark: lastItem
      ? { id: lastItem.id, updatedAt: lastItem.updatedAt }
      : null,
    tombstones: [],
  };
}

export function readSqlRowValue(
  row: Record<string, string | number | null>,
  key: string,
): string | number | null | undefined {
  return row[key];
}

export async function ensureContainerTables(execSql: ExecSql): Promise<void> {
  await defaultExplorerPersistence.ensureSchema(execSql);
}

export async function ensureDocumentTables(execSql: ExecSql): Promise<void> {
  await defaultDocumentsPersistence.ensureSchema(execSql);
}

export async function loadContainers(
  execSql: ExecSql,
): Promise<ReadonlyArray<TestContainerRecord>> {
  const storedContainers =
    await defaultExplorerPersistence.loadContainers(execSql);
  return storedContainers.map(({ container }) => container);
}

export async function saveContainer(
  execSql: ExecSql,
  container: TestContainerRecord,
  options?: TestSaveContainerOptions,
): Promise<TestContainerRecord> {
  return defaultExplorerPersistence.saveContainer(
    execSql,
    container,
    null,
    options,
  );
}

export async function saveDocumentRecord(
  execSql: ExecSql,
  scope: { appKind: string; localId: string },
  record: ExplorerDocumentRecord,
  updatedAt: string,
): Promise<void> {
  if (scope.appKind !== "container-metadata") {
    throw new Error(
      `Unsupported explorer test document scope ${scope.appKind}`,
    );
  }

  const container = (await loadContainers(execSql)).find(
    (candidate) => candidate.id === scope.localId,
  );
  if (!container) {
    throw new Error(
      `Cannot save metadata document for missing container ${scope.localId}.`,
    );
  }

  await defaultExplorerPersistence.saveContainer(execSql, container, record, {
    localUpdatedAt: updatedAt,
  });
}

export async function createExplorerMetadataContainerProjection(input: {
  containerId: string;
  metadataDocumentId?: string;
  encapsulationPublicKey: Uint8Array;
  organizationId: string;
  parentProjection?: ContainerWriterProjectionResponse;
  signerKeyFingerprint: string;
  signerPrivateKey: Uint8Array;
  userId: string;
}): Promise<ContainerWriterProjectionResponse> {
  return createContainerWriterProjectionFixture({
    containerId: input.containerId,
    encapsulationPublicKey: input.encapsulationPublicKey,
    metadataDocumentId:
      input.metadataDocumentId ?? `${input.containerId}-metadata-document`,
    organizationId: input.organizationId,
    parentProjection: input.parentProjection,
    signerKeyFingerprint: input.signerKeyFingerprint,
    signerPrivateKey: input.signerPrivateKey,
    userId: input.userId,
  });
}

export async function createExplorerMetadataCreateResponse(
  request: DocumentCreateRequest,
): Promise<StoredDocumentFixture> {
  const body = request.body as Record<string, unknown>;
  const documentId = String(Reflect.get(request.event, "objectId"));
  const event = assertAccessEvent(request.event, "metadata document event");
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

export async function createExplorerMetadataSyncResponse(input: {
  commitLsn: string;
  request: DocumentSyncRequest;
  storedDocument: StoredDocumentFixture;
}): Promise<DocumentSyncResponse> {
  const updates = await Promise.all(
    input.request.outgoingUpdates.map(async (update) => {
      const writeHeader = assertWriteHeader(
        update.writeHeader,
        "metadata sync write header",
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

export function readRequestString(
  record: Record<string, unknown>,
  key: string,
): string {
  const value = Reflect.get(record, key);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected ${key} to be a non-empty string.`);
  }

  return value;
}

export async function createExplorerContainerMutationResponse(
  request: ContainerMutationRequest,
  previousProjection?: ContainerWriterProjectionResponse | undefined,
): Promise<ContainerMutationFixture> {
  const previousKek = previousProjection?.containerKeks.at(-1);
  // Requests cite the previous head and history by hash; resolve them from the
  // projection the caller mutated, as the server resolves them from its store.
  const citedManifests = previousProjection?.path ?? [];
  const response = await createContainerMutationResponseFromRequest(
    request,
    previousKek,
    citedManifests,
  );
  const previousManifestHash = request.previousManifestRef?.manifestHash;
  const previousManifestResponse =
    citedManifests.find(
      (bundle) => bundle.manifestHash === previousManifestHash,
    ) ?? null;
  const historyByHash = new Map<string, AccessManifestBundleWireResponse>();
  for (const bundle of [
    ...(previousManifestResponse ? [previousManifestResponse] : []),
    ...(previousKek?.containerManifestHistory ?? []),
    ...response.containerKek.containerManifestHistory,
  ]) {
    if (
      Reflect.get(bundle.state, "containerId") === response.containerId &&
      !historyByHash.has(bundle.manifestHash)
    ) {
      historyByHash.set(bundle.manifestHash, bundle);
    }
  }
  const containerManifestHistory = [...historyByHash.values()];
  return containerManifestHistory.length > 0
    ? {
        ...response,
        containerKek: {
          ...response.containerKek,
          containerManifestHistory,
        },
      }
    : response;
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
