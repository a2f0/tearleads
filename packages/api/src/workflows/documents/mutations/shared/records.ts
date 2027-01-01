import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type {
  VerifiedDocumentKekTargets,
  VerifiedDocumentLinkSetManifest,
  WriteHeader,
} from "@tearleads/crypto";
import {
  makeVerifiedDocumentKekTargets,
  normalizeDocumentContentKeyKeyring,
  normalizeDocumentContentKeyPredecessorBridge,
  normalizeSignedDocumentContentKeyBundle,
} from "@tearleads/crypto";
import type {
  DocumentContentKeyBundleRequest,
  DocumentContentKeyTargetEnvelope,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import type {
  DocumentContentKeyBundleResponse,
  DocumentDekLogResponse,
  DocumentKekTargetsResponse,
  DocumentLinkSetMutationResponse,
} from "@tearleads/validators/response";
import { servedAccessManifestBundleDigest } from "../../../../access/read/accessManifestBundleDigest";
import {
  DocumentContentKeyBundleError,
  type StoredDocumentContentKeyBundle,
  type DocumentContentKeyTargetEnvelope as StoredDocumentContentKeyTargetEnvelope,
} from "../../../../access/read/documentContentKeyStore";
import type { resolveCurrentDocumentKekTargets } from "../../../../access/read/documentKekTargets";
import {
  projectionContainerKeyTarget,
  readProjectionWriteHeader,
} from "../../../../keyingProjectionRecords";
import {
  copyProjectionRecord,
  parseProjection,
  projectionCanonicalJson,
} from "../../../../keyingProjectionSchemas";
import { loadArtifactSignerPublicKey } from "../../../signerPublicKey";
import { DocumentMutationError, documentShapeError } from "../errors";

/**
 * The hash acknowledgement of a committed document create or link-set
 * mutation: the signed event and manifest hashes, the stored content-key
 * epoch, the KEK target hash this transaction resolved, and the citation
 * digest of the bundle a writer projection serves for the new head.
 */
export async function documentMutationAcknowledgement(
  manifest: VerifiedDocumentLinkSetManifest,
  contentKeyBundle: {
    readonly contentKeyEpoch: number;
    readonly currentTargets: { readonly documentKeyTargetHash: string };
  },
): Promise<Omit<DocumentLinkSetMutationResponse, "id">> {
  return {
    bundleDigest: await servedAccessManifestBundleDigest(manifest),
    contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
    eventHash: manifest.event.eventHash,
    manifestHash: manifest.manifestHash,
    targetHash: contentKeyBundle.currentTargets.documentKeyTargetHash,
  };
}

type ResolvedDocumentKekTargets = Awaited<
  ReturnType<typeof resolveCurrentDocumentKekTargets>
>;

function documentKekTargetsProjection(targets: ResolvedDocumentKekTargets) {
  return {
    documentId: targets.documentId,
    linkSetManifestHash: targets.linkSetManifestHash,
    linkedContainerManifestHashes: [...targets.linkedContainerManifestHashes],
    linkedContainerKeyEpochIds: [...targets.linkedContainerKeyEpochIds],
    targets: targets.targets.map((target) => ({ ...target })),
    documentKeyTargetHash: targets.documentKeyTargetHash,
  };
}

export function verifiedDocumentKekTargetsFromResolved(
  targets: ResolvedDocumentKekTargets,
): VerifiedDocumentKekTargets {
  return makeVerifiedDocumentKekTargets(documentKekTargetsProjection(targets));
}

export function readWriteHeader(value: unknown, label: string): WriteHeader {
  return readProjectionWriteHeader(value, label, documentShapeError);
}

export function writeHeaderRecord(
  header: WriteHeader,
): Record<string, unknown> {
  return {
    version: header.version,
    organizationId: header.organizationId,
    objectKind: header.objectKind,
    objectId: header.objectId,
    accessManifestHash: header.accessManifestHash,
    dependencyManifestHashes: [...header.dependencyManifestHashes],
    contentKeyEpoch: header.contentKeyEpoch,
    targetHash: header.targetHash,
    encryptionSuite: header.encryptionSuite,
    contentRecordId: header.contentRecordId,
    nonceDomainHash: header.nonceDomainHash,
    metadataHash: header.metadataHash,
    ciphertextHash: header.ciphertextHash,
    writerUserId: header.writerUserId,
    writerDeviceId: header.writerDeviceId,
    writerKeyFingerprint: header.writerKeyFingerprint,
    signedAt: header.signedAt,
    signature: header.signature,
  };
}

function toStoredTargetEnvelope(
  target: DocumentContentKeyTargetEnvelope,
): StoredDocumentContentKeyTargetEnvelope {
  return {
    ...projectionContainerKeyTarget(target),
    wrappingMetadata: parseProjection(
      projectionCanonicalJson,
      target.wrappingMetadata,
      "Document content-key target wrapping metadata",
      documentShapeError,
    ),
  };
}

export function toStoredContentKeyBundleInput(
  documentId: string,
  bundle: DocumentContentKeyBundleRequest,
  context?: {
    readonly actorUserId: string;
    readonly executor: DatabaseSession;
    readonly expectedAuthorizingManifestHashes?: readonly string[] | undefined;
    readonly forbidRotationWhenTargetsCurrent?: boolean | undefined;
  },
) {
  return {
    ...(context
      ? {
          actorUserId: context.actorUserId,
          ...(context.expectedAuthorizingManifestHashes !== undefined
            ? {
                expectedAuthorizingManifestHashes:
                  context.expectedAuthorizingManifestHashes,
              }
            : {}),
          ...(context.forbidRotationWhenTargetsCurrent
            ? { forbidRotationWhenTargetsCurrent: true }
            : {}),
          resolveSignerPublicKey: (signer: {
            readonly deviceName: string;
            readonly fingerprint: string;
            readonly userId: string;
          }) =>
            loadArtifactSignerPublicKey(context.executor, {
              artifact: { deviceName: signer.deviceName },
              error: (message, status) =>
                new DocumentContentKeyBundleError(message, status),
              fingerprint: signer.fingerprint,
              userId: signer.userId,
            }),
        }
      : {}),
    documentId,
    contentKeyCommitment: bundle.contentKeyCommitment,
    contentKeyEpoch: bundle.contentKeyEpoch,
    linkSetManifestHash: bundle.linkSetManifestHash,
    ...(bundle.predecessorBridge !== undefined
      ? {
          predecessorBridge:
            bundle.predecessorBridge === null
              ? null
              : normalizeDocumentContentKeyPredecessorBridge(
                  bundle.predecessorBridge,
                ),
        }
      : {}),
    ...(bundle.sealedKeyring !== undefined
      ? {
          sealedKeyring:
            bundle.sealedKeyring === null
              ? null
              : normalizeDocumentContentKeyKeyring(bundle.sealedKeyring),
        }
      : {}),
    ...(bundle.signedBundle !== undefined
      ? {
          signedBundle: normalizeSignedDocumentContentKeyBundle(
            bundle.signedBundle,
          ),
        }
      : {}),
    targetHash: bundle.targetHash,
    targets: bundle.targets.map(toStoredTargetEnvelope),
  };
}

export function assertSyncContentKeyBundleMatchesRequest(
  request: DocumentSyncRequest,
): void {
  if (
    request.containerRekeys &&
    request.containerRekeys.length > 0 &&
    request.outgoingUpdates.length === 0
  ) {
    throw new DocumentMutationError(
      "Container rekeys require outgoing document writes",
      400,
    );
  }

  if (request.contentKeyBundle && request.outgoingUpdates.length === 0) {
    throw new DocumentMutationError(
      "Content key bundles require outgoing document writes",
      400,
    );
  }

  if (!request.contentKeyBundle) {
    return;
  }

  if (
    request.contentKeyBundle.contentKeyEpoch !== request.contentKeyEpoch ||
    request.contentKeyBundle.linkSetManifestHash !==
      request.expectedLinkSetManifestHash ||
    request.contentKeyBundle.targetHash !== request.expectedTargetHash
  ) {
    throw new DocumentMutationError(
      "Content key bundle does not match sync request",
      400,
    );
  }
}

/** A served content-key epoch with the given wraps, and no keyring. */
export function toContentKeyEpochResponse(
  epoch: Omit<
    StoredDocumentContentKeyBundle,
    "bundleHash" | "documentId" | "sealedKeyring" | "targets"
  >,
  targets: readonly StoredDocumentContentKeyTargetEnvelope[],
  recordErrorFactory: (message: string) => Error,
): Omit<DocumentDekLogResponse["epochs"][number], "sealedKeyring"> {
  return {
    contentKeyCommitment: epoch.contentKeyCommitment,
    contentKeyEpoch: epoch.contentKeyEpoch,
    linkSetManifestHash: epoch.linkSetManifestHash,
    predecessorBridge: epoch.predecessorBridge
      ? { ...epoch.predecessorBridge }
      : null,
    signedBundle: {
      ...epoch.signedBundle,
      authorizingManifestHashes: [
        ...epoch.signedBundle.authorizingManifestHashes,
      ],
      openingContainerManifestHashes: [
        ...epoch.signedBundle.openingContainerManifestHashes,
      ],
    },
    targetHash: epoch.targetHash,
    targets: targets.map((target) => ({
      ...projectionContainerKeyTarget(target),
      wrappingMetadata: copyProjectionRecord(
        target.wrappingMetadata,
        "Document content-key target wrapping metadata",
        recordErrorFactory,
      ),
    })),
  };
}

export function toContentKeyBundleResponse(
  bundle: StoredDocumentContentKeyBundle,
  recordErrorFactory: (message: string) => Error = documentShapeError,
  options?: { readonly includeSealedKeyring?: boolean | undefined },
): DocumentContentKeyBundleResponse {
  const includeKeyring = options?.includeSealedKeyring ?? true;
  return {
    documentId: bundle.documentId,
    ...toContentKeyEpochResponse(bundle, bundle.targets, recordErrorFactory),
    sealedKeyring:
      includeKeyring && bundle.sealedKeyring
        ? { ...bundle.sealedKeyring }
        : null,
  };
}

export function toDocumentKekTargetsResponse(
  targets: ResolvedDocumentKekTargets,
): DocumentKekTargetsResponse {
  return documentKekTargetsProjection(targets);
}
