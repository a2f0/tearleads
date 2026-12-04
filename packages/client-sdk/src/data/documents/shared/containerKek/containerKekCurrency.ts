import { KeyingVerificationError } from "@tearleads/crypto";
import { isPlainObject as isPlainRecord } from "@tearleads/validators/isPlainObject";
import type {
  AccessManifestBundleWireResponse,
  ContainerKekResponse,
  DocumentWriterProjectionResponse,
  PublicContainerManifestPathResponse,
} from "@tearleads/validators/response";

/**
 * A write path cites a retired ancestor key epoch. Retryable: this writer's
 * next sync pass, or a peer, re-keys the stale container parent-first.
 */
export class ContainerKekRepairRequiredError extends Error {
  constructor(
    readonly containerId: string,
    message = `Container write requires ancestor KEK repair for ${containerId}`,
  ) {
    super(message);
    this.name = "ContainerKekRepairRequiredError";
  }
}

/**
 * The stale container is one this writer cannot re-key: it holds no key for it
 * or lacks write access on its path. It must not be handed that key either — a
 * stale container's KEK may be held by a revoked ancestor member — so the
 * repair belongs to a member with access at or above the container, normally
 * the device that rotated the ancestor. Queued writes wait for that repair.
 */
export class ContainerKekRepairInaccessibleError extends ContainerKekRepairRequiredError {
  constructor(containerId: string) {
    super(
      containerId,
      `Container ${containerId} needs a key repair from a member with access to it; queued changes sync afterwards`,
    );
    this.name = "ContainerKekRepairInaccessibleError";
  }
}

function readPublicManifestStateString(
  bundle: AccessManifestBundleWireResponse,
  field: string,
): string | null {
  const value = isPlainRecord(bundle.state)
    ? Reflect.get(bundle.state, field)
    : undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Proves whole-path KEK currency for a co-linked container from public signed
 * manifests alone (#3588 Option 2B): every `container.rekey`, `revoke`,
 * `move`, or `create` updates both `parentManifestHash` and
 * `containerKeyEpochId`, whereas `grant` and `recite` preserve both. Thus
 * every edge along the live path is KEK-current iff the child's pinned parent
 * manifest has the exact same `containerKeyEpochId` as the current parent
 * manifest on the path.
 */
function assertPublicContainerManifestPathCurrent(
  entry: PublicContainerManifestPathResponse,
  bundlesByHash: ReadonlyMap<string, AccessManifestBundleWireResponse>,
): void {
  for (let index = 1; index < entry.path.length; index += 1) {
    const parent = entry.path[index - 1];
    const child = entry.path[index];
    if (!parent || !child) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `Public container path for ${entry.containerId} is incomplete`,
      );
    }
    const parentEpochId = readPublicManifestStateString(
      parent,
      "containerKeyEpochId",
    );
    const pinnedParentHash = readPublicManifestStateString(
      child,
      "parentManifestHash",
    );
    const childContainerId =
      readPublicManifestStateString(child, "containerId") ?? entry.containerId;
    if (!parentEpochId || !pinnedParentHash) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `Public container path for ${entry.containerId} is missing KEK epoch metadata`,
      );
    }
    const pinnedParent = bundlesByHash.get(pinnedParentHash);
    if (!pinnedParent) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `Public container path for ${entry.containerId} omits pinned parent manifest ${pinnedParentHash}`,
      );
    }
    const pinnedParentEpochId = readPublicManifestStateString(
      pinnedParent,
      "containerKeyEpochId",
    );
    if (pinnedParentEpochId !== parentEpochId) {
      throw new ContainerKekRepairInaccessibleError(childContainerId);
    }
  }
}

/** Recovery can open retired keys; new ciphertext must not use their stale descendants. */
export function assertContainerKekPathCurrent(
  keks: readonly Pick<
    ContainerKekResponse,
    "containerId" | "containerKeyEpochId" | "parentContainerKeyEpochId"
  >[],
): void {
  for (const [index, kek] of keks.entries()) {
    const expectedParentEpoch =
      index === 0 ? null : keks[index - 1]?.containerKeyEpochId;
    if (kek.parentContainerKeyEpochId !== expectedParentEpoch) {
      throw new ContainerKekRepairRequiredError(kek.containerId);
    }
  }
}

function indexProjectionManifestBundles(
  projection: DocumentWriterProjectionResponse,
): Map<string, AccessManifestBundleWireResponse> {
  const bundlesByHash = new Map<string, AccessManifestBundleWireResponse>();
  const addBundles = (bundles: readonly AccessManifestBundleWireResponse[]) => {
    for (const bundle of bundles) {
      bundlesByHash.set(bundle.manifestHash, bundle);
    }
  };
  addBundles(projection.documentContainerManifestHistory);
  for (const path of projection.authorizingContainerPaths) {
    addBundles(path.path);
  }
  for (const entry of projection.linkedContainerPublicPaths ?? []) {
    addBundles(entry.path);
  }
  return bundlesByHash;
}

export function assertDocumentKekPathsCurrent(
  projection: DocumentWriterProjectionResponse,
  containerIds?: ReadonlySet<string>,
): void {
  for (const path of projection.authorizingContainerPaths) {
    if (!containerIds || containerIds.has(path.containerId)) {
      assertContainerKekPathCurrent(path.containerKeks);
    }
  }
  const publicPaths = projection.linkedContainerPublicPaths;
  if (!publicPaths?.length) return;
  const bundlesByHash = indexProjectionManifestBundles(projection);
  for (const entry of publicPaths) {
    if (!containerIds || containerIds.has(entry.containerId)) {
      assertPublicContainerManifestPathCurrent(entry, bundlesByHash);
    }
  }
}
