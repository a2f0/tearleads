import type { VerifiedContainerAccessManifest } from "../containerAccess/containerAccessTypes";
import type {
  ContainerKekParentBinding,
  VerifiedContainerKekState,
} from "./containerKekTypes";

/*
 * A parent's signed lineage, as `@tearleads/core` reads it to resolve the
 * epoch a child is pinned to once its parent has left that epoch.
 *
 * A container's lifetime of manifests, and of key epochs, has no limit a
 * request could carry, so the lineage does not cross manifest by manifest,
 * nor epoch by epoch. It is gathered here by following each manifest to the
 * one before it, from the manifest the parent's verified state names, and
 * crosses as its shape:
 *
 * - whether the walk reached a first manifest;
 * - the distinct container ids its manifests hold;
 * - `epochs`, the key epochs it went through, in order: a number counts
 *   consecutive epochs none of which the lineage was at before; a list of
 *   one number is an epoch it was at before, by when it first was, counted
 *   from zero; `null` is one or more manifests without a key. Consecutive
 *   manifests at one epoch are one;
 * - the id of the last key epoch, and the manifest that began the epoch the
 *   child is pinned to, with what its event signed and when that epoch
 *   first was.
 *
 * Which ids are one id is read here, as a lookup by id is. What the shape
 * means is the core's: it holds every container to the parent's, counts the
 * key epochs, refuses one that returns, and resolves the pinned one. An
 * honest lineage of any length crosses as one count.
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

/** The key epochs a lineage went through, as its header describes them. */
class EpochShape {
  readonly epochs: unknown[] = [];
  readonly #ids = indexer();
  #latest: number | undefined;

  /** Notes a manifest without a key: one mark for any number in a row. */
  keyless(): void {
    if (this.epochs.at(-1) !== null) this.epochs.push(null);
  }

  /**
   * Notes a manifest at `epochId`, and answers when that epoch first was if
   * this manifest is the first at it.
   */
  at(epochId: unknown): number | undefined {
    const known = this.#ids.values.length;
    const position = this.#ids.of(epochId);
    if (position === this.#latest) return undefined;
    this.#latest = position;
    if (position < known) {
      // An epoch the lineage was at before: named by when it first was.
      this.epochs.push([position]);
      return undefined;
    }
    // An epoch not met before: counted with the new ones before it.
    const last = this.epochs.at(-1);
    if (typeof last === "number") {
      this.epochs[this.epochs.length - 1] = last + 1;
    } else {
      this.epochs.push(1);
    }
    return position;
  }
}

function lineageShape(
  lineage: readonly Manifest[],
  pinnedEpochId: unknown,
  parents: ManifestsByHash,
): Evidence {
  const containerIds = indexer();
  const shape = new EpochShape();
  let headEpochId: unknown;
  let pinned: Evidence | undefined;
  for (const manifest of lineage) {
    containerIds.of(manifest?.state?.containerId);
    const epochId = manifest?.state?.containerKeyEpochId;
    if (!epochId) {
      shape.keyless();
      continue;
    }
    headEpochId = epochId;
    const position = shape.at(epochId);
    if (position !== undefined && epochId === pinnedEpochId) {
      pinned = {
        position,
        containerKeyEpochId: epochId,
        manifestHash: manifest?.manifestHash,
        ...creationEvidence(manifest, parents),
      };
    }
  }
  return {
    containerIds: containerIds.values,
    epochs: shape.epochs,
    headEpochId,
    pinned,
  };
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
  const { complete, lineage } = walkToFirst(
    parent.accessManifestHash,
    input.parents(),
  );
  return {
    complete,
    ...lineageShape(lineage, pinnedEpochId, input.parents),
  };
}
