import {
  KeyingVerificationError,
  type PrincipalPolicyAuthorization,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  PublicContainerManifestPathResponse,
} from "@tearleads/validators/response";
import type { ProjectionCheckpointContext } from "../checkpoints/checkpointContext";
import { verifyContainerManifestPath } from "../container/containerPathVerification";
import type {
  PrincipalPolicyCache,
  ProjectionUserKeyResolver,
  ReferencedPrincipalPolicyWarmer,
} from "../types";
import { assertContainerHeadsDescendFromFloors } from "./documentDependencyPaths";

type PolicyWarmer = ReferencedPrincipalPolicyWarmer | undefined;

export interface VerifiedLinkedContainerPublicPaths {
  readonly verifiedHeads: readonly VerifiedContainerAccessManifest[];
  readonly verifiedPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
}

function assertVerifiedPublicPathLeaf(
  index: number,
  containerId: string,
  verifiedPath: readonly VerifiedContainerAccessManifest[],
): VerifiedContainerAccessManifest {
  const leaf = verifiedPath.at(-1);
  if (!leaf || leaf.state.containerId !== containerId) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `Document writer projection linked container public path[${index}] leaf does not match container ${containerId}`,
    );
  }
  if (
    leaf.state.containerKeyEpochId === null ||
    leaf.state.containerKeyPublicKey === null
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      `Document writer projection linked container public path[${index}] leaf is missing a container wrapping key`,
    );
  }
  return leaf;
}

function assertVerifiedPublicPathEdges(
  index: number,
  verifiedPath: readonly VerifiedContainerAccessManifest[],
  verifiedByHash: ReadonlyMap<string, VerifiedContainerAccessManifest>,
): void {
  for (let nodeIndex = 1; nodeIndex < verifiedPath.length; nodeIndex += 1) {
    const parent = verifiedPath[nodeIndex - 1];
    const child = verifiedPath[nodeIndex];
    if (!parent || !child) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `Document writer projection linked container public path[${index}] is incomplete`,
      );
    }
    const pinnedParentHash = child.state.parentManifestHash;
    if (pinnedParentHash === null) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `Document writer projection linked container public path[${index}][${nodeIndex}] is missing a parent manifest pin`,
      );
    }
    const pinnedParent = verifiedByHash.get(pinnedParentHash);
    if (!pinnedParent) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `Document writer projection linked container public path[${index}][${nodeIndex}] omits pinned parent manifest ${pinnedParentHash}`,
      );
    }
    if (pinnedParent.state.containerId !== parent.state.containerId) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `Document writer projection linked container public path[${index}][${nodeIndex}] pinned parent container mismatch`,
      );
    }
  }
}

/**
 * Verifies every public root-to-leaf manifest path served for co-linked
 * containers outside the caller's authorizing paths (#3588 Option 2B).
 *
 * Each path is verified as current (`servedAsCurrent: true`) with local
 * checkpoint enforcement, full authorization evidence, non-null ML-KEM public
 * key at the leaf, and verified pinned-parent manifests along every edge so
 * whole-path KEK currency checks (`assertDocumentKekPathsCurrent`) can never
 * be bypassed by omitting historical parent manifests.
 */
export async function verifyLinkedContainerPublicPaths(input: {
  readonly authorizationEvidence: readonly PrincipalPolicyAuthorization[];
  readonly authorizingContainerIds: ReadonlySet<string>;
  readonly bundlesByHash: ReadonlyMap<string, AccessManifestBundleWireResponse>;
  readonly checkpointContext: ProjectionCheckpointContext;
  readonly paths: readonly PublicContainerManifestPathResponse[];
  readonly principalPolicyCache: PrincipalPolicyCache;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly verifiedByHash: Map<string, VerifiedContainerAccessManifest>;
  readonly warmReferencedPrincipalPolicies?: PolicyWarmer;
}): Promise<VerifiedLinkedContainerPublicPaths> {
  const seenContainerIds = new Set<string>(input.authorizingContainerIds);
  const verifiedHeads: VerifiedContainerAccessManifest[] = [];
  const verifiedPaths: (readonly VerifiedContainerAccessManifest[])[] = [];

  for (const [index, entry] of input.paths.entries()) {
    if (seenContainerIds.has(entry.containerId)) {
      throw new KeyingVerificationError(
        "duplicate_entry",
        `Document writer projection linked container public path[${index}] duplicates container ${entry.containerId}`,
      );
    }
    seenContainerIds.add(entry.containerId);

    const verifiedPath = await verifyContainerManifestPath({
      authorizationEvidence: input.authorizationEvidence,
      authorizationMembership: "referenced",
      bundlesByHash: input.bundlesByHash,
      checkpointContext: input.checkpointContext,
      enforceLocalCheckpoints: true,
      label: `Document writer projection linked container public path[${index}]`,
      path: entry.path,
      principalPolicyCache: input.principalPolicyCache,
      requireAuthorizationEvidence: true,
      resolveUserKey: input.resolveUserKey,
      servedAsCurrent: true,
      verifiedByHash: input.verifiedByHash,
      warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
    });

    const leaf = assertVerifiedPublicPathLeaf(
      index,
      entry.containerId,
      verifiedPath,
    );
    assertVerifiedPublicPathEdges(index, verifiedPath, input.verifiedByHash);

    verifiedHeads.push(leaf);
    verifiedPaths.push(verifiedPath);
  }

  return { verifiedHeads, verifiedPaths };
}

/**
 * Ensures every verified co-linked public path stays within the document's
 * organization, agrees on shared ancestors, and descends from every container
 * lineage floor proved by the document's signed manifest history — closing
 * rollback attacks even on a cold device with no local checkpoints for the
 * co-linked folder.
 */
export function assertLinkedContainerPublicPathsConsistentWithDocument(input: {
  readonly headFloors:
    | ReadonlyMap<string, VerifiedContainerAccessManifest>
    | undefined;
  readonly headManifest: VerifiedDocumentLinkSetManifest;
  readonly manifestsByHash: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
  readonly verifiedPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
}): void {
  if (input.verifiedPaths.length === 0) return;
  const citedByContainerId = new Map<string, VerifiedContainerAccessManifest>();
  for (const [index, path] of input.verifiedPaths.entries()) {
    for (const node of path) {
      if (
        node.state.organizationId !== input.headManifest.state.organizationId
      ) {
        throw new KeyingVerificationError(
          "object_mismatch",
          `Document writer projection linked container public path[${index}] crosses organizations`,
        );
      }
      const existing = citedByContainerId.get(node.state.containerId);
      if (existing && existing.manifestHash !== node.manifestHash) {
        throw new KeyingVerificationError(
          "equivocation",
          `Document writer projection linked container public paths disagree on container ${node.state.containerId}`,
        );
      }
      citedByContainerId.set(node.state.containerId, node);
    }
  }
  if (input.headFloors?.size) {
    assertContainerHeadsDescendFromFloors({
      citedByContainerId,
      floorByContainerId: input.headFloors,
      label: "Document writer projection linked container public path",
      manifestsByHash: input.manifestsByHash,
    });
  }
}
