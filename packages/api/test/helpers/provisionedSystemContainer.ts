import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  computeDocumentContentRecordMetadataHash,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument as createLoroDocument,
  emptyVersionVector,
  encodeVersionVector,
  exportUpdatesSince,
  getUpdateVersionVectors,
} from "@tearleads/loro";
import {
  type ContainerMutationRequest,
  type DocumentCreateRequest,
  documentCreateSeedSyncRequest,
  type ProvisionedDocumentRequest,
  type ProvisionedSystemContainerRequest,
} from "@tearleads/validators/request";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { signWithDocumentEnvelope } from "./documents/documentEnvelopeFixture";
import { toWireRecord } from "./registration/wire";

function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function readHeaderString(
  header: Record<string, unknown>,
  key: string,
): string {
  const value = Reflect.get(header, key);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected write header ${key}`);
  }
  return value;
}

export async function deriveOrganizationSystemSlot(
  namespace: string,
  organizationId: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify({
        namespace,
        organizationId,
        version: 1,
      }),
    ),
  );
  return `sys_v1_${toBase64Url(new Uint8Array(digest))}`;
}

export function deriveRosterProfileContainerSystemSlot(
  organizationId: string,
): Promise<string> {
  return deriveOrganizationSystemSlot(
    "tearleads.organization-roster-profiles",
    organizationId,
  );
}

export function deriveOrganizationMetadataContainerSystemSlot(
  organizationId: string,
): Promise<string> {
  return deriveOrganizationSystemSlot(
    "tearleads.organization-metadata",
    organizationId,
  );
}

export async function createProvisionedTrashFixture(input: {
  container: ContainerMutationRequest;
  containerProjection: ContainerWriterProjectionResponse;
  metadataDocument: DocumentCreateRequest;
  metadataDocumentId: string;
  organizationId: string;
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signingPrivateKey: Uint8Array;
  userId: string;
}): Promise<ProvisionedSystemContainerRequest> {
  return createProvisionedMetadataContainerFixture({
    container: input.container,
    containerProjection: input.containerProjection,
    initialName: "Trash",
    metadataDocument: input.metadataDocument,
    documentId: input.metadataDocumentId,
    fixtureLabel: "trash-metadata",
    organizationId: input.organizationId,
    signerDeviceId: input.signerDeviceId,
    signerKeyFingerprint: input.signerKeyFingerprint,
    signingPrivateKey: input.signingPrivateKey,
    systemSlot: await deriveOrganizationSystemSlot(
      "tearleads.trash",
      input.organizationId,
    ),
    userId: input.userId,
  });
}

export async function createProvisionedMetadataContainerFixture(input: {
  container: ContainerMutationRequest;
  containerProjection: ContainerWriterProjectionResponse;
  documentId: string;
  fixtureLabel: string;
  initialName: string;
  metadataDocument: DocumentCreateRequest;
  organizationId: string;
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signingPrivateKey: Uint8Array;
  systemSlot: string;
  userId: string;
}): Promise<ProvisionedSystemContainerRequest> {
  const provisionedDocument = await createProvisionedDocumentFixture({
    containerProjection: input.containerProjection,
    document: input.metadataDocument,
    documentId: input.documentId,
    fixtureLabel: input.fixtureLabel,
    initialName: input.initialName,
    organizationId: input.organizationId,
    signerDeviceId: input.signerDeviceId,
    signerKeyFingerprint: input.signerKeyFingerprint,
    signingPrivateKey: input.signingPrivateKey,
    userId: input.userId,
  });

  return {
    container: input.container,
    metadataDocument: input.metadataDocument,
    initialMetadataSync: provisionedDocument.initialSync,
    systemSlot: input.systemSlot,
  };
}

export async function createProvisionedDocumentFixture(input: {
  containerProjection: ContainerWriterProjectionResponse;
  document: DocumentCreateRequest;
  documentId: string;
  fixtureLabel: string;
  initialName: string;
  organizationId: string;
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signingPrivateKey: Uint8Array;
  userId: string;
}): Promise<ProvisionedDocumentRequest> {
  const updateId = crypto.randomUUID();
  const document = await createLoroDocument(
    `${input.fixtureLabel}-${updateId}`,
  );
  const partialStartVersionVector = encodeVersionVector(document);
  document.getText("name").update(input.initialName);
  const vectors = getUpdateVersionVectors(
    exportUpdatesSince(document, partialStartVersionVector),
  );
  const plaintextHash = `plaintext-hash:${updateId}`;
  const bundle = input.document.contentKeyBundle;
  const nonceDomain = {
    version: 1 as const,
    organizationId: input.organizationId,
    objectKind: "document" as const,
    objectId: input.documentId,
    contentKeyEpoch: bundle.contentKeyEpoch,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: updateId,
  };
  const { encryptedData, writeHeader } = await signWithDocumentEnvelope(
    `encrypted-${input.fixtureLabel}:${updateId}`,
    {
      ...nonceDomain,
      dependencyManifestHashes: input.containerProjection.path
        .map((bundle) => bundle.manifestHash)
        .sort(),
      accessManifestHash: bundle.linkSetManifestHash,
      targetHash: bundle.targetHash,
      nonceDomainHash: await computeContentRecordNonceDomainHash(nonceDomain),
      metadataHash: await computeDocumentContentRecordMetadataHash({
        dependencyVersionVector: emptyVersionVector(),
        documentId: input.documentId,
        partialEndVersionVector: vectors.partialEndVersionVector,
        partialStartVersionVector: vectors.partialStartVersionVector,
        plaintextHash,
        updateId,
      }),
      writerUserId: input.userId,
      writerDeviceId: input.signerDeviceId,
      writerKeyFingerprint: input.signerKeyFingerprint,
      signedAt: "2026-07-12T12:00:00.000Z",
    },
    input.signingPrivateKey,
    bundle.contentKeyCommitment,
  );

  return {
    ...input.document,
    // The seed carries its update alone; the API rebuilds the sync from the
    // document's own bundle and target path.
    initialSync: {
      outgoingUpdates: [
        {
          dependencyVersionVector: emptyVersionVector(),
          encryptedData,
          id: updateId,
          partialStartVersionVector: vectors.partialStartVersionVector,
          partialEndVersionVector: vectors.partialEndVersionVector,
          plaintextHash,
          writeHeader: toWireRecord(
            writeHeader,
            `${input.fixtureLabel} initial header`,
          ),
        },
      ],
    },
  };
}

export async function createOptionalProvisionedDocumentFixture(input: {
  containerProjection: ContainerWriterProjectionResponse | undefined;
  document: DocumentCreateRequest | undefined;
  documentId: string | undefined;
  fixtureLabel: string;
  initialName: string;
  organizationId: string;
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signingPrivateKey: Uint8Array;
  userId: string;
}): Promise<ProvisionedDocumentRequest | undefined> {
  if (!input.containerProjection || !input.document || !input.documentId) {
    return undefined;
  }
  return createProvisionedDocumentFixture({
    ...input,
    containerProjection: input.containerProjection,
    document: input.document,
    documentId: input.documentId,
  });
}

/**
 * Re-signs a fixture seed as a dependency-bearing delta. The server cannot
 * inspect encrypted Loro bytes, so the signed non-empty start vector exercises
 * the provisioning-only genesis invariant rather than a signature mismatch.
 */
export async function makeProvisionedDocumentSeedDependencyBearing(
  request: ProvisionedDocumentRequest,
  signingPrivateKey: Uint8Array,
): Promise<void> {
  const update = request.initialSync.outgoingUpdates[0];
  if (!update) {
    throw new Error("Expected provisioned document update");
  }
  const sync = documentCreateSeedSyncRequest(request, request.initialSync);

  const document = await createLoroDocument(`dependent-seed-${update.id}`);
  document.getText("dependency").update("not included in seed");
  const partialStartVersionVector = encodeVersionVector(document);
  document.getText("name").update("dependency-bearing seed");
  const vectors = getUpdateVersionVectors(
    exportUpdatesSince(document, partialStartVersionVector),
  );
  const header = update.writeHeader;
  const nonceDomain = {
    version: 1 as const,
    organizationId: readHeaderString(header, "organizationId"),
    objectKind: "document" as const,
    objectId: readHeaderString(header, "objectId"),
    contentKeyEpoch: sync.contentKeyEpoch,
    encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
    contentRecordId: readHeaderString(header, "contentRecordId"),
  };
  const { encryptedData, writeHeader } = await signWithDocumentEnvelope(
    `dependent-seed:${update.id}`,
    {
      ...nonceDomain,
      dependencyManifestHashes: [
        ...new Set(
          (sync.authorizingContainerPathRefs ?? []).flatMap((path) =>
            path.map((ref) => ref.manifestHash),
          ),
        ),
      ].sort(),
      accessManifestHash: sync.expectedLinkSetManifestHash,
      targetHash: sync.expectedTargetHash,
      nonceDomainHash: await computeContentRecordNonceDomainHash(nonceDomain),
      metadataHash: await computeDocumentContentRecordMetadataHash({
        dependencyVersionVector: update.dependencyVersionVector,
        documentId: nonceDomain.objectId,
        partialEndVersionVector: vectors.partialEndVersionVector,
        partialStartVersionVector: vectors.partialStartVersionVector,
        plaintextHash: update.plaintextHash,
        updateId: update.id,
      }),
      writerUserId: readHeaderString(header, "writerUserId"),
      writerDeviceId: readHeaderString(header, "writerDeviceId"),
      writerKeyFingerprint: readHeaderString(header, "writerKeyFingerprint"),
      signedAt: readHeaderString(header, "signedAt"),
    },
    signingPrivateKey,
    request.contentKeyBundle.contentKeyCommitment,
  );

  request.initialSync.outgoingUpdates[0] = {
    ...update,
    encryptedData,
    partialStartVersionVector: vectors.partialStartVersionVector,
    partialEndVersionVector: vectors.partialEndVersionVector,
    writeHeader: toWireRecord(writeHeader, "dependency-bearing seed header"),
  };
}
