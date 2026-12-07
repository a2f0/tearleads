import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import type {
  ContainerKekParentBinding,
  VerifiedContainerKekState,
} from "./containerKekTypes";

/*
 * A parent's signed lineage, as `@tearleads/core` reads it to resolve the
 * epoch a child is pinned to once its parent has left that epoch.
 *
 * A container's lifetime of manifests has no limit, so the lineage does not
 * cross manifest by manifest. It is gathered here by following each
 * manifest to the one before it, from the manifest the parent's verified
 * state names, and crosses as the runs of consecutive manifests that are of
 * one container and at one key epoch. Nothing the core decides depends on
 * how long a run is. The core is told whether the walk reached a first
 * manifest, holds every run to the parent's container, counts the key
 * epochs, refuses one that returns, and reads the manifest that began the
 * pinned epoch, which crosses with what its event signed.
 */

type Manifest = VerifiedContainerAccessManifest;
type Evidence = Record<string, unknown>;

/** Verified manifests by their hash: of two under one, the later. */
export type ManifestsByHash = () => ReadonlyMap<unknown, Manifest>;

/**
 * What the event that made a manifest signed about the container's parent,
 * and the parent's manifest it cites, looked up by its hash among the
 * parent's verified manifests: the core holds that manifest to the hash.
 */
export function creationEvidence(
  manifest: Manifest,
  parents: ManifestsByHash,
): Evidence {
  const state = manifest?.state;
  const parentManifestHash = state?.parentManifestHash;
  const cited =
    typeof parentManifestHash === "string"
      ? parents().get(parentManifestHash)
      : undefined;
  return {
    eventType: manifest?.event?.event?.eventType,
    eventHash: manifest?.event?.eventHash,
    organizationId: state?.organizationId,
    parentContainerId: state?.parentContainerId,
    parentManifestHash,
    dependencyManifestHashes: manifest?.event?.event?.dependencyManifestHashes,
    parentCitation: cited && {
      manifestHash: cited.manifestHash,
      containerId: cited.state?.containerId,
      containerKeyEpochId: cited.state?.containerKeyEpochId,
      organizationId: cited.state?.organizationId,
    },
  };
}

/** Where each distinct value is in a list of them. */
export function indexer(): {
  readonly values: unknown[];
  readonly of: (value: unknown) => number;
} {
  const values: unknown[] = [];
  const positions = new Map<unknown, number>();
  return {
    values,
    of: (value) => {
      const known = positions.get(value);
      if (known !== undefined) return known;
      positions.set(value, values.length);
      values.push(value);
      return values.length - 1;
    },
  };
}

/** The manifests from the parent's first to the one its state names. */
function walkToFirst(
  head: unknown,
  parents: ReadonlyMap<unknown, Manifest>,
): { readonly lineage: Manifest[]; readonly complete: boolean } {
  const lineage: Manifest[] = [];
  const seen = new Set<unknown>();
  let hash = head;
  while (hash !== null) {
    const manifest = parents.get(hash);
    // A manifest that is missing, or met twice, ends the walk short.
    if (manifest === undefined || seen.has(hash)) {
      return { lineage: lineage.reverse(), complete: false };
    }
    seen.add(hash);
    lineage.push(manifest);
    hash = manifest?.manifest?.previousManifestHash;
  }
  return { lineage: lineage.reverse(), complete: true };
}

/**
 * The parent's lineage as the core reads it, or `undefined` where the core
 * does not: the caller gave no history, the parent's state names no
 * manifest to walk from, or the child is pinned to the epoch the parent is
 * at. The core decides each of those itself and faults on a lineage it
 * needs and does not have.
 */
export function parentLineageEvidence(input: {
  readonly parent:
    | ContainerKekParentBinding
    | VerifiedContainerKekState
    | null
    | undefined;
  readonly parentManifestHistory: readonly Manifest[] | undefined;
  readonly pinnedEpochId: unknown;
  readonly parents: ManifestsByHash;
}): unknown {
  const { parent, pinnedEpochId } = input;
  if (
    !parent ||
    input.parentManifestHistory === undefined ||
    input.parentManifestHistory === null ||
    !("accessManifestHash" in parent) ||
    parent.containerKeyEpochId === pinnedEpochId
  ) {
    return undefined;
  }
  const parents = input.parents();
  const { complete, lineage } = walkToFirst(parent.accessManifestHash, parents);
  const ids = indexer();
  const runs: unknown[][] = [];
  let previous: readonly [unknown, unknown] | undefined;
  for (const manifest of lineage) {
    const containerId = manifest?.state?.containerId;
    const epochId = manifest?.state?.containerKeyEpochId;
    if (previous?.[0] === containerId && previous[1] === epochId) continue;
    previous = [containerId, epochId];
    const run: unknown[] = [ids.of(containerId), ids.of(epochId)];
    // The manifest that began the pinned epoch is read by name.
    if (epochId === pinnedEpochId) {
      run.push({
        manifestHash: manifest?.manifestHash,
        ...creationEvidence(manifest, input.parents),
      });
    }
    runs.push(run);
  }
  return { complete, ids: ids.values, runs };
}
