import {
  KeyingVerificationError,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
  type VerifiedDocumentLinkSetSnapshot,
} from "@tearleads/crypto";
import { MAX_CONTAINER_PATH_LENGTH } from "@tearleads/validators/util";
import {
  assertCitedAncestorsDoNotRegress,
  descendsFrom,
} from "../container/containerAncestorCitations";

/**
 * Collects every container manifest hash cited by `headManifest` and any of
 * its verified predecessors in `verifiedByHash`. Each such hash is a signed
 * statement proving that container head already existed at or before this
 * document manifest, so later transitions, writes, bindings, and purges
 * cannot regress that container to an older epoch or a same-epoch fork.
 */
export function collectDocumentManifestFloorHashes(input: {
  readonly headManifest: Pick<
    VerifiedDocumentLinkSetManifest,
    "manifestHash" | "state" | "event"
  >;
  readonly trustedPredecessorByHash?:
    | ReadonlyMap<string, VerifiedDocumentLinkSetSnapshot>
    | undefined;
  readonly verifiedByHash: ReadonlyMap<string, VerifiedDocumentLinkSetManifest>;
}): string[] {
  const floors = new Set<string>();
  const visited = new Set<string>();
  let current:
    | Pick<VerifiedDocumentLinkSetManifest, "manifestHash" | "state" | "event">
    | undefined = input.headManifest;
  while (current && !visited.has(current.manifestHash)) {
    visited.add(current.manifestHash);
    for (const hash of current.event.event.dependencyManifestHashes) {
      floors.add(hash);
    }
    const previousHash: string | null = current.state.previousManifestHash;
    if (previousHash === null) {
      break;
    }
    const previous = input.verifiedByHash.get(previousHash);
    if (!previous) {
      if (input.trustedPredecessorByHash?.has(previousHash)) {
        break;
      }
      throw new KeyingVerificationError(
        "missing_dependency",
        `Document manifest history is missing predecessor ${previousHash} required to verify lineage floors`,
      );
    }
    current = previous;
  }
  return [...floors];
}

function assertHeadDescendsFromFloor(input: {
  readonly citedHead: VerifiedContainerAccessManifest | undefined;
  readonly floor: VerifiedContainerAccessManifest | undefined;
  readonly label: string;
  readonly manifestsByHash: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
}): void {
  const { citedHead, floor } = input;
  if (!citedHead || !floor || citedHead.manifestHash === floor.manifestHash) {
    return;
  }
  if (!descendsFrom(input.manifestsByHash, citedHead, floor)) {
    throw new KeyingVerificationError(
      "rollback",
      `${input.label} cites a head of container ${citedHead.state.containerId} that does not descend from the head an earlier signed document statement already proved current`,
    );
  }
}

export function assertContainerHeadsDescendFromFloors(input: {
  readonly citedByContainerId: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
  readonly floorByContainerId?:
    | ReadonlyMap<string, VerifiedContainerAccessManifest>
    | undefined;
  readonly floorManifestHashes?: readonly string[] | undefined;
  readonly label: string;
  readonly manifestsByHash: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
}): void {
  for (const [containerId, citedHead] of input.citedByContainerId) {
    assertHeadDescendsFromFloor({
      citedHead,
      floor: input.floorByContainerId?.get(containerId),
      label: input.label,
      manifestsByHash: input.manifestsByHash,
    });
  }
  for (const floorHash of input.floorManifestHashes ?? []) {
    const floor = input.manifestsByHash.get(floorHash);
    if (!floor) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `${input.label} is missing container manifest ${floorHash} required to verify lineage floors`,
      );
    }
    assertHeadDescendsFromFloor({
      citedHead: input.citedByContainerId.get(floor.state.containerId),
      floor,
      label: input.label,
      manifestsByHash: input.manifestsByHash,
    });
  }
}

/**
 * Rebuild historical authorization from the event's signed heads, not from
 * creation-time parent pins or the server's grouping of dependency paths.
 * Paths in the evidence index only supply verified manifests. Authorization
 * uses exactly the ancestor heads this event signed, regardless of grouping.
 * Prefix paths are evidence too; crypto authorization admits only leaves named
 * by the signed document link set or committed content target set.
 */
export function resolveEventContainerPaths(input: {
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly dependencyManifestHashes: readonly string[];
  readonly floorByContainerId?:
    | ReadonlyMap<string, VerifiedContainerAccessManifest>
    | undefined;
  readonly floorManifestHashes?: readonly string[] | undefined;
  readonly label?: string | undefined;
  readonly targetManifestHash?: string;
}): {
  dependencyContainerPaths: VerifiedContainerAccessManifest[][];
  targetContainerPath: readonly VerifiedContainerAccessManifest[] | undefined;
} {
  const manifests = new Map<string, VerifiedContainerAccessManifest>();
  for (const path of input.containerPathByManifestHash.values()) {
    for (const manifest of path) {
      manifests.set(manifest.manifestHash, manifest);
    }
  }
  const cited = new Map<string, VerifiedContainerAccessManifest>();
  for (const hash of input.dependencyManifestHashes) {
    const manifest = manifests.get(hash);
    if (!manifest) {
      throw new KeyingVerificationError(
        "missing_dependency",
        "Document event cites an unavailable container manifest",
      );
    }
    if (cited.has(manifest.state.containerId)) {
      throw new KeyingVerificationError(
        "duplicate_entry",
        "Document event cites two heads of one container",
      );
    }
    cited.set(manifest.state.containerId, manifest);
  }
  if (input.floorByContainerId?.size || input.floorManifestHashes?.length) {
    assertContainerHeadsDescendFromFloors({
      citedByContainerId: cited,
      floorByContainerId: input.floorByContainerId,
      floorManifestHashes: input.floorManifestHashes,
      label: input.label ?? "Document event",
      manifestsByHash: manifests,
    });
  }
  const dependencyContainerPaths = [...cited.values()].map((leaf) => {
    const reversed: VerifiedContainerAccessManifest[] = [];
    const seen = new Set<string>();
    let containerId: string | null = leaf.state.containerId;
    while (containerId !== null) {
      if (
        seen.has(containerId) ||
        reversed.length >= MAX_CONTAINER_PATH_LENGTH
      ) {
        throw new KeyingVerificationError(
          "object_mismatch",
          "Document event cited container path is cyclic or too deep",
        );
      }
      seen.add(containerId);
      const ancestor = cited.get(containerId);
      if (!ancestor) {
        throw new KeyingVerificationError(
          "missing_dependency",
          `Document event does not cite ancestor ${containerId}`,
        );
      }
      if (ancestor.state.organizationId !== leaf.state.organizationId) {
        throw new KeyingVerificationError(
          "object_mismatch",
          "Document event cited container path crosses organizations",
        );
      }
      reversed.push(ancestor);
      containerId = ancestor.state.parentContainerId;
    }
    const path = reversed.reverse();
    // The cited descendant is itself an earlier signed statement. Its own
    // citations establish floors for every ancestor, even when the server
    // supplied these verified manifests in separate projection paths.
    assertCitedAncestorsDoNotRegress({
      bundlesByHash: new Map(),
      label: "Document event",
      verifiedByHash: manifests,
      citedAncestors: path.slice(0, -1),
      previousManifest: leaf,
    });
    return path;
  });
  return {
    dependencyContainerPaths,
    targetContainerPath:
      input.targetManifestHash === undefined
        ? undefined
        : dependencyContainerPaths.find(
            (path) => path.at(-1)?.manifestHash === input.targetManifestHash,
          ),
  };
}
