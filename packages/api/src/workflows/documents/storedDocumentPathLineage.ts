import {
  KeyingVerificationError,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";

import {
  type StoredManifestLineage,
  storedManifestDescendsFrom,
} from "../containers/writerProjection/storedManifestLineage";

type LoadManifest = (hash: string) => Promise<VerifiedContainerAccessManifest>;

export type DocumentFloorsByHash = Map<
  string,
  Map<string, VerifiedContainerAccessManifest>
>;

/**
 * Records container head floors for a verified document manifest using the
 * unified directly-cited leaf rule shared with the client SDK.
 */
export function recordStoredDocumentFloors(input: {
  readonly containerPaths: readonly (readonly VerifiedContainerAccessManifest[])[];
  readonly floorsByDocumentHash: DocumentFloorsByHash;
  readonly manifestHash: string;
  readonly previousFloors: ReadonlyMap<string, VerifiedContainerAccessManifest>;
}): Map<string, VerifiedContainerAccessManifest> {
  const nextFloors = new Map(input.previousFloors);
  for (const path of input.containerPaths) {
    const leaf = path.at(-1);
    if (leaf) {
      nextFloors.set(leaf.state.containerId, leaf);
    }
  }
  input.floorsByDocumentHash.set(input.manifestHash, nextFloors);
  return nextFloors;
}

async function collectUncachedDocumentChain(input: {
  readonly floorsByDocumentHash: DocumentFloorsByHash;
  readonly loadDocumentHistory: (
    documentId: string,
  ) => Promise<ReadonlyMap<string, VerifiedDocumentLinkSetManifest>>;
  readonly previous: VerifiedDocumentLinkSetManifest;
}): Promise<{
  readonly baseFloors: ReadonlyMap<string, VerifiedContainerAccessManifest>;
  readonly chain: VerifiedDocumentLinkSetManifest[];
}> {
  const historyByHash = await input.loadDocumentHistory(
    input.previous.state.documentId,
  );
  const chain: VerifiedDocumentLinkSetManifest[] = [];
  const visited = new Set<string>();
  let current: VerifiedDocumentLinkSetManifest | undefined = input.previous;
  let baseFloors: ReadonlyMap<string, VerifiedContainerAccessManifest> =
    new Map();

  while (current) {
    const existing = input.floorsByDocumentHash.get(current.manifestHash);
    if (existing) {
      baseFloors = existing;
      break;
    }
    if (visited.has(current.manifestHash)) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "stored document manifest history contains a cycle",
      );
    }
    visited.add(current.manifestHash);
    chain.push(current);
    const parentHash: string | null = current.state.previousManifestHash;
    if (parentHash === null) break;
    const parent = historyByHash.get(parentHash);
    if (!parent) {
      throw new KeyingVerificationError(
        "missing_dependency",
        "stored document manifest predecessor is missing",
      );
    }
    current = parent;
  }

  chain.reverse();
  return { baseFloors, chain };
}

async function foldDocumentManifestFloors(input: {
  readonly lineageByHash: StoredManifestLineage;
  readonly loadContainerManifest: LoadManifest;
  readonly manifest: VerifiedDocumentLinkSetManifest;
  readonly previousFloors: ReadonlyMap<string, VerifiedContainerAccessManifest>;
}): Promise<Map<string, VerifiedContainerAccessManifest>> {
  const nextFloors = new Map(input.previousFloors);
  for (const hash of input.manifest.event.event.dependencyManifestHashes) {
    const containerHead = await input.loadContainerManifest(hash);
    const existingFloor = nextFloors.get(containerHead.state.containerId);
    if (
      existingFloor &&
      existingFloor.manifestHash !== containerHead.manifestHash &&
      !(await storedManifestDescendsFrom({
        selected: containerHead,
        floor: existingFloor,
        loadManifest: input.loadContainerManifest,
        lineageByHash: input.lineageByHash,
      }))
    ) {
      throw new KeyingVerificationError(
        "rollback",
        "document event cites a container head that does not descend from the head an earlier signed document statement already proved current",
      );
    }
    nextFloors.set(containerHead.state.containerId, containerHead);
  }
  return nextFloors;
}

/**
 * Resolves the cumulative container head floor map for `previousManifest`.
 * On a cold chain walk `floorsByDocumentHash` hits in O(1); when `previousManifest`
 * bypassed predecessor walks via a verification marker, this walks the document's
 * retained history once from a single bulk query back to the nearest cached
 * floor or genesis so floors for previously unlinked containers are preserved.
 */
export async function resolveStoredDocumentPreviousFloors(input: {
  readonly floorsByDocumentHash: DocumentFloorsByHash;
  readonly lineageByHash: StoredManifestLineage;
  readonly loadContainerManifest: LoadManifest;
  readonly loadDocumentHistory: (
    documentId: string,
  ) => Promise<ReadonlyMap<string, VerifiedDocumentLinkSetManifest>>;
  readonly previousManifest: VerifiedDocumentLinkSetManifest | null;
}): Promise<Map<string, VerifiedContainerAccessManifest>> {
  const previous = input.previousManifest;
  if (!previous) return new Map();
  const cached = input.floorsByDocumentHash.get(previous.manifestHash);
  if (cached) return cached;

  const { baseFloors, chain } = await collectUncachedDocumentChain({
    floorsByDocumentHash: input.floorsByDocumentHash,
    loadDocumentHistory: input.loadDocumentHistory,
    previous,
  });
  let runningFloors = new Map(baseFloors);
  for (const manifest of chain) {
    runningFloors = await foldDocumentManifestFloors({
      lineageByHash: input.lineageByHash,
      loadContainerManifest: input.loadContainerManifest,
      manifest,
      previousFloors: runningFloors,
    });
    input.floorsByDocumentHash.set(manifest.manifestHash, runningFloors);
  }
  return runningFloors;
}

/** A selected ancestor cannot precede or fork from a head the child proves. */
export async function assertStoredDocumentPathLineage(input: {
  readonly path: readonly VerifiedContainerAccessManifest[];
  readonly loadManifest: LoadManifest;
  readonly lineageByHash: StoredManifestLineage;
}): Promise<void> {
  const child = input.path.at(-1);
  if (!child || input.path.length < 2) return;
  const ancestors = new Map(
    input.path.slice(0, -1).map((head) => [head.state.containerId, head]),
  );
  const floors = new Set(child.event.event.dependencyManifestHashes);
  if (child.state.parentManifestHash)
    floors.add(child.state.parentManifestHash);
  for (const hash of floors) {
    const floor = await input.loadManifest(hash);
    const head = ancestors.get(floor.state.containerId);
    if (!head) continue;
    if (
      !(await storedManifestDescendsFrom({
        selected: head,
        floor,
        loadManifest: input.loadManifest,
        lineageByHash: input.lineageByHash,
      }))
    )
      throw new KeyingVerificationError(
        "rollback",
        "document event cites an ancestor that does not descend from the head an earlier signed statement already proved current",
      );
  }
}

/**
 * Every cited container head must descend from any head of that same container
 * already cited by an earlier signed manifest in this document's history.
 */
export async function assertStoredDocumentContainerLineageFloors(input: {
  readonly citedByContainerId: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
  readonly floorByContainerId: ReadonlyMap<
    string,
    VerifiedContainerAccessManifest
  >;
  readonly loadManifest: LoadManifest;
  readonly lineageByHash: StoredManifestLineage;
}): Promise<void> {
  for (const [containerId, selected] of input.citedByContainerId) {
    const floor = input.floorByContainerId.get(containerId);
    if (!floor || selected.manifestHash === floor.manifestHash) continue;
    if (
      !(await storedManifestDescendsFrom({
        selected,
        floor,
        loadManifest: input.loadManifest,
        lineageByHash: input.lineageByHash,
      }))
    ) {
      throw new KeyingVerificationError(
        "rollback",
        "document event cites a container head that does not descend from the head an earlier signed document statement already proved current",
      );
    }
  }
}
