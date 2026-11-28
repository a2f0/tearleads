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

function collectAnchoredLeafHashesByContainer(input: {
  readonly anchoredContainerIds: ReadonlySet<string>;
  readonly blobKekTargets: VerifiedBlobKekTargets;
  readonly documentId: string;
}): Map<string, Set<string>> {
  const hashesByContainer = new Map<string, Set<string>>();
  for (const target of input.blobKekTargets.targets) {
    if (
      target.documentId !== input.documentId ||
      !input.anchoredContainerIds.has(target.containerId)
    ) {
      continue;
    }
    const existing = hashesByContainer.get(target.containerId);
    if (existing) existing.add(target.containerManifestHash);
    else {
      hashesByContainer.set(
        target.containerId,
        new Set([target.containerManifestHash]),
      );
    }
  }
  return hashesByContainer;
}

function isAnchoredBlobWriteLeaf(
  leaf: VerifiedContainerAccessManifest | undefined,
  anchoredLeafHashesByContainer: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (!leaf) return false;
  return (
    anchoredLeafHashesByContainer
      .get(leaf.state.containerId)
      ?.has(leaf.manifestHash) ?? false
  );
}

function assertAnchoredBlobWriteLeaves(input: {
  readonly anchoredLeafHashesByContainer: ReadonlyMap<
    string,
    ReadonlySet<string>
  >;
  readonly dependencyContainerPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
}): void {
  const anchoredPaths = input.dependencyContainerPaths.filter((path) =>
    isAnchoredBlobWriteLeaf(path.at(-1), input.anchoredLeafHashesByContainer),
  );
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
  // whose verified container id is linked to this document or an ancestor
  // manifest on an anchored path, so an unrelated same-org container cannot
  // be smuggled into write-header auth even via a mislabeled target entry.
  for (const path of input.dependencyContainerPaths) {
    const leaf = path.at(-1);
    if (
      leaf &&
      !isAnchoredBlobWriteLeaf(leaf, input.anchoredLeafHashesByContainer) &&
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
  // Historical blobs legitimately anchor to an earlier verified manifest of
  // this document (the manifest under which the blob bytes were written),
  // while `assertAttachmentBindingVerified` separately verifies the active
  // binding. Unanchored manifests outside this document's verified projection
  // cannot authenticate write authority here and are intentionally refused.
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
  const anchoredLeafHashesByContainer = collectAnchoredLeafHashesByContainer({
    anchoredContainerIds,
    blobKekTargets: input.blobKekTargets,
    documentId: input.documentId,
  });
  if (anchoredLeafHashesByContainer.size === 0) {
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
    anchoredLeafHashesByContainer,
    dependencyContainerPaths,
  });
  return dependencyContainerPaths;
}
