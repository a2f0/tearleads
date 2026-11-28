import {
  KeyingVerificationError,
  type VerifiedBlobKekTargets,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import {
  collectDocumentManifestFloorHashes,
  type DocumentWriterProjectionAuthorization,
  resolveEventContainerPaths,
} from "../../../data/keyingProjectionVerification";

// `blobKekTargets.documentManifestHashes` is the exact set of document
// manifests bound into `blobAccessManifestHash` when the blob write header was
// signed, so the union of their lineage floors is the exact floor set the
// writer already observed at write time.
function collectAnchoredFloorHashes(input: {
  readonly anchoredManifests: readonly VerifiedDocumentLinkSetManifest[];
  readonly documentManifestByHash: ReadonlyMap<
    string,
    VerifiedDocumentLinkSetManifest
  >;
}): string[] {
  const floorManifestHashes = new Set<string>();
  for (const manifest of input.anchoredManifests) {
    for (const hash of collectDocumentManifestFloorHashes({
      headManifest: manifest,
      verifiedByHash: input.documentManifestByHash,
    })) {
      floorManifestHashes.add(hash);
    }
  }
  return [...floorManifestHashes];
}

function assertAnchoredBlobWriteLeaves(input: {
  readonly anchoredLeafHashes: ReadonlySet<string>;
  readonly dependencyContainerPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
}): void {
  const anchoredPaths = input.dependencyContainerPaths.filter((path) => {
    const leaf = path.at(-1);
    return (
      leaf !== undefined && input.anchoredLeafHashes.has(leaf.manifestHash)
    );
  });
  if (anchoredPaths.length === 0) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment blob write header does not cite a target linked to this document",
    );
  }
  const anchoredAncestorManifestHashes = new Set<string>();
  for (const path of anchoredPaths) {
    for (const ancestor of path.slice(0, -1)) {
      anchoredAncestorManifestHashes.add(ancestor.manifestHash);
    }
  }
  // Every leaf cited by the write header must either be an anchored target
  // linked to this document or an ancestor manifest on an anchored path, so
  // an unrelated same-org container cannot be smuggled into write-header auth.
  for (const path of input.dependencyContainerPaths) {
    const leaf = path.at(-1);
    if (
      leaf &&
      !input.anchoredLeafHashes.has(leaf.manifestHash) &&
      !anchoredAncestorManifestHashes.has(leaf.manifestHash)
    ) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "Attachment blob write header cites a container not linked to this document",
      );
    }
  }
}

/**
 * Anchors a blob write header's served `writeAuthorization` and cited
 * container paths to verified manifests of the document being decrypted.
 * Without this check, a read-only member who holds write access to an
 * unrelated same-organization container could collude with a dishonest API
 * to forge attachment bytes using an unanchored `writeAuthorization`.
 */
export function resolveAnchoredBlobWriteContainerPaths(input: {
  readonly authorization: DocumentWriterProjectionAuthorization;
  readonly blobKekTargets: VerifiedBlobKekTargets;
  readonly dependencyManifestHashes: readonly string[];
  readonly documentId: string;
  readonly organizationId: string;
}): VerifiedContainerAccessManifest[][] {
  if (input.blobKekTargets.organizationId !== input.organizationId) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment blob write authorization belongs to another organization",
    );
  }
  // A blob may be bound to multiple documents (so `documentManifestHashes` can
  // include other documents not in this projection), and historical blobs
  // legitimately anchor to the historical manifest they were written under
  // (while `assertAttachmentBindingVerified` separately verifies the active
  // binding). Requiring at least one verified manifest for this document plus
  // matching targets/leaves blocks cross-container same-org forgery while
  // preserving multi-document and historical attachment decryption.
  const anchoredManifests = input.blobKekTargets.documentManifestHashes
    .map((hash) => input.authorization.documentManifestByHash.get(hash))
    .filter(
      (manifest): manifest is VerifiedDocumentLinkSetManifest =>
        manifest !== undefined &&
        manifest.state.documentId === input.documentId &&
        manifest.state.organizationId === input.organizationId,
    );
  if (anchoredManifests.length === 0) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment blob write authorization is not anchored to a verified document manifest",
    );
  }
  const anchoredContainerIds = new Set(
    anchoredManifests.flatMap((manifest) => manifest.state.linkedContainerIds),
  );
  const anchoredLeafHashes = new Set(
    input.blobKekTargets.targets
      .filter(
        (target) =>
          target.documentId === input.documentId &&
          anchoredContainerIds.has(target.containerId),
      )
      .map((target) => target.containerManifestHash),
  );
  if (anchoredLeafHashes.size === 0) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Attachment blob write authorization has no target linked to this document",
    );
  }
  const { dependencyContainerPaths } = resolveEventContainerPaths({
    containerPathByManifestHash:
      input.authorization.containerPathByManifestHash,
    dependencyManifestHashes: input.dependencyManifestHashes,
    floorManifestHashes: collectAnchoredFloorHashes({
      anchoredManifests,
      documentManifestByHash: input.authorization.documentManifestByHash,
    }),
    label: "Attachment blob write header",
  });
  assertAnchoredBlobWriteLeaves({
    anchoredLeafHashes,
    dependencyContainerPaths,
  });
  return dependencyContainerPaths;
}
