import {
  KeyingVerificationError,
  normalizeDocumentContentKeyKeyring,
  normalizeDocumentContentKeyPredecessorBridge,
  normalizeSignedDocumentContentKeyBundle,
  type PrincipalPolicyAuthorization,
  resolveHistoricalContainerPathUserAccessLevel,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentContentKeyBundle,
  type VerifiedDocumentLinkSetManifest,
  verifyDocumentContentKeyBundle,
} from "@tearleads/crypto";
import type { DocumentContentKeyBundleResponse } from "@tearleads/validators/response";
import { ProjectionDependencyUnavailableError } from "../../shared/dependencyUnavailable";
import { resolveArtifactSignerPublicKey } from "../artifactSigner";
import { descendsFrom } from "../container/containerAncestorCitations";
import type { ProjectionUserKeyResolver } from "../types";
import {
  assertContainerHeadsDescendFromFloors,
  collectDocumentManifestFloorHashes,
  resolveEventContainerPaths,
} from "./documentDependencyPaths";

export interface VerifiableDocumentContentKeyBundle {
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly predecessorBridge: DocumentContentKeyBundleResponse["predecessorBridge"];
  readonly sealedKeyring: DocumentContentKeyBundleResponse["sealedKeyring"];
  readonly signedBundle: DocumentContentKeyBundleResponse["signedBundle"];
  readonly targets: readonly {
    readonly containerId: string;
    readonly containerKeyEpochId: string;
    readonly containerManifestHash: string;
  }[];
}

function collectVerifiedContainerManifests(
  containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >,
): Map<string, VerifiedContainerAccessManifest> {
  const manifestsByHash = new Map<string, VerifiedContainerAccessManifest>();
  for (const path of containerPathByManifestHash.values()) {
    for (const manifest of path) {
      manifestsByHash.set(manifest.manifestHash, manifest);
    }
  }
  return manifestsByHash;
}

function resolveOpeningContainerManifests(input: {
  readonly expectedOrganizationId: string;
  readonly floorManifestHashes: readonly string[];
  readonly manifestsByHash: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
  readonly openingContainerManifestHashes: readonly string[];
  readonly openingManifest: VerifiedDocumentLinkSetManifest;
}): Map<string, VerifiedContainerAccessManifest> {
  const openingByContainerId = new Map<
    string,
    VerifiedContainerAccessManifest
  >();
  for (const hash of input.openingContainerManifestHashes) {
    const manifest = input.manifestsByHash.get(hash);
    if (!manifest) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `Document content-key bundle cites unverified opening container manifest ${hash}`,
      );
    }
    if (manifest.state.organizationId !== input.expectedOrganizationId) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "Document content-key bundle opening container manifest crosses organizations",
      );
    }
    if (openingByContainerId.has(manifest.state.containerId)) {
      throw new KeyingVerificationError(
        "duplicate_entry",
        "Document content-key bundle names a linked container more than once",
      );
    }
    openingByContainerId.set(manifest.state.containerId, manifest);
  }

  const linkedContainerIds = input.openingManifest.state.linkedContainerIds;
  if (
    openingByContainerId.size !== linkedContainerIds.length ||
    linkedContainerIds.some(
      (containerId) => !openingByContainerId.has(containerId),
    )
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Document content-key bundle opening container manifests do not match the opening link set",
    );
  }

  if (input.floorManifestHashes.length > 0) {
    assertContainerHeadsDescendFromFloors({
      citedByContainerId: openingByContainerId,
      floorManifestHashes: input.floorManifestHashes,
      label: "Document content-key bundle",
      manifestsByHash: input.manifestsByHash,
    });
  }

  return openingByContainerId;
}

function assertTargetMatchesOpeningManifest(input: {
  readonly containerId: string;
  readonly manifestsByHash: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
  readonly openingManifest: VerifiedContainerAccessManifest;
  readonly target: VerifiableDocumentContentKeyBundle["targets"][number];
}): void {
  const { containerId, openingManifest, target } = input;
  if (
    target.containerKeyEpochId !== openingManifest.state.containerKeyEpochId
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `Document content-key bundle target for container ${containerId} does not match its signed opening manifest KEK epoch`,
    );
  }
  if (target.containerManifestHash === openingManifest.manifestHash) return;
  const targetManifest = input.manifestsByHash.get(
    target.containerManifestHash,
  );
  if (!targetManifest) {
    throw new KeyingVerificationError(
      "missing_dependency",
      `Document content-key bundle target for container ${containerId} cites unverified manifest ${target.containerManifestHash}`,
    );
  }
  if (
    targetManifest.state.containerId !== containerId ||
    targetManifest.state.containerKeyEpochId !==
      openingManifest.state.containerKeyEpochId
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `Document content-key bundle target for container ${containerId} does not match its signed opening manifest`,
    );
  }
  if (!descendsFrom(input.manifestsByHash, targetManifest, openingManifest)) {
    throw new KeyingVerificationError(
      "rollback",
      `Document content-key bundle target for container ${containerId} does not descend from its signed opening manifest`,
    );
  }
}

function assertBundleTargetsMatchOpeningManifests(input: {
  readonly manifestsByHash: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
  readonly openingByContainerId: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
  readonly requireAllOpeningTargets: boolean;
  readonly targets: VerifiableDocumentContentKeyBundle["targets"];
}): void {
  const targetsByContainerId = new Map<
    string,
    VerifiableDocumentContentKeyBundle["targets"][number]
  >();
  for (const target of input.targets) {
    if (targetsByContainerId.has(target.containerId)) {
      throw new KeyingVerificationError(
        "duplicate_entry",
        "Document content-key bundle repeats a container target",
      );
    }
    targetsByContainerId.set(target.containerId, target);
  }

  for (const [containerId, openingManifest] of input.openingByContainerId) {
    const target = targetsByContainerId.get(containerId);
    if (!target) {
      if (input.requireAllOpeningTargets) {
        throw new KeyingVerificationError(
          "object_mismatch",
          `Document content-key bundle is missing opening target for container ${containerId}`,
        );
      }
      continue;
    }
    assertTargetMatchesOpeningManifest({
      containerId,
      manifestsByHash: input.manifestsByHash,
      openingManifest,
      target,
    });
  }
}

function assertBundleSignerHasWriteAccess(input: {
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly floorManifestHashes: readonly string[];
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly signedBundle: ReturnType<
    typeof normalizeSignedDocumentContentKeyBundle
  >;
}): void {
  const { dependencyContainerPaths } = resolveEventContainerPaths({
    containerPathByManifestHash: input.containerPathByManifestHash,
    dependencyManifestHashes: input.signedBundle.authorizingManifestHashes,
    floorManifestHashes: input.floorManifestHashes,
    label: "Document content-key bundle",
  });
  const openingHashSet = new Set(
    input.signedBundle.openingContainerManifestHashes,
  );
  const authorizingPaths = dependencyContainerPaths.filter((path) => {
    const leafHash = path.at(-1)?.manifestHash;
    return leafHash !== undefined && openingHashSet.has(leafHash);
  });
  const hasWriteAccess = authorizingPaths.some((path) => {
    const level = resolveHistoricalContainerPathUserAccessLevel({
      path,
      principalPolicies: input.principalPolicies,
      userId: input.signedBundle.signerUserId,
    });
    return level === "write" || level === "admin";
  });
  if (!hasWriteAccess) {
    throw new KeyingVerificationError(
      "unauthorized",
      "Document content-key bundle signer lacks write access on any linked container",
    );
  }
}

/**
 * Cryptographically verifies a document content-key bundle's writer signature,
 * bridge/keyring commitments, opening link-set manifest + container head
 * bindings, lineage floors, and the signer's write/admin authority along at
 * least one cited root-to-leaf path (#3588 Option C1).
 *
 * Closing this check on every untrusted projection prevents a dishonest server
 * from planting a server-chosen DEK with a matching commitment under
 * ML-KEM-1024 public-key wrapping.
 */
export async function verifyDocumentContentKeyBundleAuthorization(input: {
  readonly bundle: VerifiableDocumentContentKeyBundle;
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly documentManifestByHash: ReadonlyMap<
    string,
    VerifiedDocumentLinkSetManifest
  >;
  readonly expectedPredecessorCommitment?: string | null | undefined;
  readonly headManifest: VerifiedDocumentLinkSetManifest;
  readonly principalPolicies: readonly PrincipalPolicyAuthorization[];
  readonly requireSealedKeyring?: boolean | undefined;
  readonly requireTargetsMatchOpening?: boolean | undefined;
  readonly resolveUserKey: ProjectionUserKeyResolver;
}): Promise<VerifiedDocumentContentKeyBundle> {
  const signedBundle = normalizeSignedDocumentContentKeyBundle(
    input.bundle.signedBundle,
  );
  const signerPublicKey = await resolveArtifactSignerPublicKey(
    input.resolveUserKey,
    {
      deviceName: signedBundle.signerDeviceId,
      signingKeyFingerprint: signedBundle.signerKeyFingerprint,
      userId: signedBundle.signerUserId,
    },
  );
  if (!signerPublicKey) {
    throw new ProjectionDependencyUnavailableError(
      `Document content-key bundle signer public key could not be resolved for ${signedBundle.signerUserId}`,
    );
  }

  const verified = await verifyDocumentContentKeyBundle({
    bundle: signedBundle,
    expectedContentKeyCommitment: input.bundle.contentKeyCommitment,
    expectedContentKeyEpoch: input.bundle.contentKeyEpoch,
    expectedDocumentId: input.headManifest.state.documentId,
    expectedOrganizationId: input.headManifest.state.organizationId,
    ...(input.expectedPredecessorCommitment !== undefined
      ? { expectedPredecessorCommitment: input.expectedPredecessorCommitment }
      : {}),
    predecessorBridge:
      input.bundle.predecessorBridge === null
        ? null
        : normalizeDocumentContentKeyPredecessorBridge(
            input.bundle.predecessorBridge,
          ),
    requireSealedKeyring: input.requireSealedKeyring ?? true,
    sealedKeyring:
      input.bundle.sealedKeyring === null
        ? null
        : normalizeDocumentContentKeyKeyring(input.bundle.sealedKeyring),
    signerPublicKey,
  });
  if (!verified.ok) throw verified.error;

  const openingManifest = input.documentManifestByHash.get(
    signedBundle.linkSetManifestHash,
  );
  if (!openingManifest) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "Document content-key bundle references an unverified link-set manifest",
    );
  }
  const manifestsByHash = collectVerifiedContainerManifests(
    input.containerPathByManifestHash,
  );
  const floorManifestHashes = collectDocumentManifestFloorHashes({
    headManifest: openingManifest,
    verifiedByHash: input.documentManifestByHash,
  });
  const openingByContainerId = resolveOpeningContainerManifests({
    expectedOrganizationId: input.headManifest.state.organizationId,
    floorManifestHashes,
    manifestsByHash,
    openingContainerManifestHashes: signedBundle.openingContainerManifestHashes,
    openingManifest,
  });
  assertBundleTargetsMatchOpeningManifests({
    manifestsByHash,
    openingByContainerId,
    requireAllOpeningTargets: input.requireTargetsMatchOpening ?? true,
    targets: input.bundle.targets,
  });
  assertBundleSignerHasWriteAccess({
    containerPathByManifestHash: input.containerPathByManifestHash,
    floorManifestHashes,
    principalPolicies: input.principalPolicies,
    signedBundle,
  });

  return verified.value;
}
