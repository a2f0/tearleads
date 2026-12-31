import {
  CONTENT_RECORD_ENCRYPTION_SUITE,
  computeContentRecordNonceDomainHash,
  computeDocumentContentRecordMetadataHash,
} from "@tearleads/crypto";
import {
  createDocument,
  emptyVersionVector,
  encodeVersionVector,
  exportUpdatesSince,
  getUpdateVersionVectors,
} from "@tearleads/loro";
import type { TestUser } from "@tearleads/test-utils";
import type { DocumentSyncRequest } from "@tearleads/validators/request";
import type { CreatedDocumentFixture } from "./documents/documentAcknowledgementFixture";
import { signWithDocumentEnvelope } from "./documents/documentEnvelopeFixture";
import type { StoredRootFixture } from "./keyingWriterProjectionKit";

type ContainerPathRefs = NonNullable<
  DocumentSyncRequest["authorizingContainerPathRefs"]
>;

function rootPathRefs(
  root: Pick<StoredRootFixture, "bundle" | "kekState">,
): ContainerPathRefs {
  return [
    [
      {
        containerId: root.kekState.containerId,
        manifestHash: root.bundle.manifestHash,
      },
    ],
  ];
}

/**
 * Vectors a writer signs in place of the ones its payload carries: the server
 * cannot read the payload, so only the signed span is visible to it.
 */
export interface DeclaredSpan {
  readonly partialEndVersionVector: string;
  readonly partialStartVersionVector: string;
}

/** Override signing key and device name for device-signed sync requests. */
export interface DocumentUpdateSignerOverride {
  readonly deviceName: string;
  readonly keyFingerprint: string;
  readonly signingPrivateKey: Uint8Array;
}

async function createSignedOrdinaryUpdate(input: {
  readonly authorizingContainerPathRefs: ContainerPathRefs;
  readonly contentKeyCommitment?: string | undefined;
  readonly contentKeyBundle?: CreatedDocumentFixture["contentKeyBundle"];
  readonly created: CreatedDocumentFixture;
  readonly declaredSpan?: DeclaredSpan | undefined;
  /** The dependency vector to sign and send; none when absent. */
  readonly dependencyVersionVector?: string | undefined;
  readonly owner: TestUser;
  readonly signer?: DocumentUpdateSignerOverride | undefined;
  readonly updateId?: string | undefined;
}) {
  const dependencyVersionVector =
    input.dependencyVersionVector ?? emptyVersionVector();
  const contentKeyBundle =
    input.contentKeyBundle ?? input.created.contentKeyBundle;
  const id = input.updateId ?? crypto.randomUUID();
  const document = await createDocument(`sync-audit-${id}`);
  const partialStartVersionVector = encodeVersionVector(document);
  document.getText("text").update(`sync audit update ${id}`);
  const exportedVectors = getUpdateVersionVectors(
    exportUpdatesSince(document, partialStartVersionVector),
  );
  const vectors = {
    ...exportedVectors,
    ...input.declaredSpan,
  };
  const plaintextHash = `plaintext-hash:${id}`;
  const organizationId = String(
    Reflect.get(input.created.accessManifest.state, "organizationId"),
  );
  const { encryptedData, writeHeader } = await signWithDocumentEnvelope(
    `encrypted-sync-audit-update:${id}`,
    {
      version: 1,
      dependencyManifestHashes: [
        ...new Set(
          input.authorizingContainerPathRefs.flatMap((path) =>
            path.map((ref) => ref.manifestHash),
          ),
        ),
      ].sort(),
      organizationId,
      objectKind: "document",
      objectId: input.created.id,
      accessManifestHash: contentKeyBundle.linkSetManifestHash,
      contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
      targetHash: contentKeyBundle.targetHash,
      encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
      contentRecordId: id,
      nonceDomainHash: await computeContentRecordNonceDomainHash({
        version: 1,
        organizationId,
        objectKind: "document",
        objectId: input.created.id,
        contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
        encryptionSuite: CONTENT_RECORD_ENCRYPTION_SUITE,
        contentRecordId: id,
      }),
      metadataHash: await computeDocumentContentRecordMetadataHash({
        dependencyVersionVector,
        documentId: input.created.id,
        partialEndVersionVector: vectors.partialEndVersionVector,
        partialStartVersionVector: vectors.partialStartVersionVector,
        plaintextHash,
        updateId: id,
      }),
      writerUserId: input.owner.userId,
      writerDeviceId: input.signer?.deviceName ?? "test-device",
      writerKeyFingerprint:
        input.signer?.keyFingerprint ?? input.owner.fingerprint,
      signedAt: "2026-04-27T12:00:00.000Z",
    },
    input.signer?.signingPrivateKey ?? input.owner.signing.signingPrivateKey,
    input.contentKeyCommitment ?? contentKeyBundle.contentKeyCommitment,
  );
  return {
    dependencyVersionVector,
    encryptedData,
    id,
    plaintextHash,
    vectors,
    writeHeader: writeHeader as unknown as Record<string, unknown>,
  };
}

export async function createSignedDocumentSyncRequest(input: {
  /** Defaults to the root alone; the update's header cites every path. */
  readonly authorizingContainerPathRefs?: ContainerPathRefs | undefined;
  /**
   * The commitment the update's envelope and any carried bundle declare;
   * defaults to `CONTENT_KEY_COMMITMENT_FIXTURE`.
   */
  readonly contentKeyCommitment?: string | undefined;
  /**
   * Signs the update (and the request expectations) against this bundle
   * instead of the create-time one — e.g. a healed epoch+1 bundle re-wrapped
   * to post-revoke targets. Pair with includeContentKeyBundle to carry the
   * bundle in the request so the server stores it.
   */
  readonly contentKeyBundle?: CreatedDocumentFixture["contentKeyBundle"];
  readonly created: CreatedDocumentFixture;
  readonly declaredSpan?: DeclaredSpan | undefined;
  /** The dependency vector to sign and send; none when absent. */
  readonly dependencyVersionVector?: string | undefined;
  readonly includeContentKeyBundle?: boolean;
  readonly owner: TestUser;
  readonly root: Pick<StoredRootFixture, "bundle" | "kekState">;
  readonly signer?: DocumentUpdateSignerOverride | undefined;
  /** Re-signs a queued update under its existing id. */
  readonly updateId?: string | undefined;
}): Promise<{
  readonly request: DocumentSyncRequest;
  readonly updateId: string;
}> {
  const contentKeyBundle =
    input.contentKeyBundle ?? input.created.contentKeyBundle;
  const authorizingContainerPathRefs =
    input.authorizingContainerPathRefs ?? rootPathRefs(input.root);
  const update = await createSignedOrdinaryUpdate({
    ...input,
    authorizingContainerPathRefs,
  });
  return {
    updateId: update.id,
    request: {
      contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
      expectedLinkSetManifestHash: contentKeyBundle.linkSetManifestHash,
      expectedTargetHash: contentKeyBundle.targetHash,
      ...(input.includeContentKeyBundle
        ? {
            contentKeyBundle: {
              contentKeyCommitment:
                input.contentKeyCommitment ??
                contentKeyBundle.contentKeyCommitment,
              contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
              linkSetManifestHash: contentKeyBundle.linkSetManifestHash,
              predecessorBridge: contentKeyBundle.predecessorBridge,
              sealedKeyring: contentKeyBundle.sealedKeyring,
              signedBundle: contentKeyBundle.signedBundle,
              targetHash: contentKeyBundle.targetHash,
              targets: contentKeyBundle.targets,
            },
          }
        : {}),
      authorizingContainerPathRefs,
      localVersionVector: null,
      outgoingUpdates: [
        {
          dependencyVersionVector: update.dependencyVersionVector,
          encryptedData: update.encryptedData,
          id: update.id,
          partialStartVersionVector: update.vectors.partialStartVersionVector,
          partialEndVersionVector: update.vectors.partialEndVersionVector,
          plaintextHash: update.plaintextHash,
          writeHeader: update.writeHeader,
        },
      ],
      supportsPullPagination: true,
    },
  };
}

/**
 * A document's first update as a create or an attachment bind carries it:
 * one signed update from empty, its end as the local version.
 */
export async function createFirstUpdateSyncRequest(input: {
  readonly authorizingContainerPathRefs?: ContainerPathRefs | undefined;
  readonly document: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: Pick<StoredRootFixture, "bundle" | "kekState">;
  readonly updateId?: string | undefined;
}): Promise<{ readonly id: string; readonly request: DocumentSyncRequest }> {
  const { request, updateId } = await createSignedDocumentSyncRequest({
    authorizingContainerPathRefs: input.authorizingContainerPathRefs,
    created: input.document,
    owner: input.owner,
    root: input.root,
    updateId: input.updateId,
  });
  const [update] = request.outgoingUpdates;
  if (!update) throw new Error("Expected one update");
  return {
    id: updateId,
    request: { ...request, localVersionVector: update.partialEndVersionVector },
  };
}
