import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { isRejectedDecodedProjection } from "@tearleads/validators/response";
import { projectionGeneration } from "../projectionGeneration";
import type {
  ContainerState,
  RemoteContainerHydrationState,
} from "../remoteHydration/types";
import type { ContainerWorkflowRuntime } from "./types";

function cachedProjectionMatchesContainerState(input: {
  containerState: ContainerState;
  projection: ContainerWriterProjectionResponse;
}): boolean {
  const { containerState, projection } = input;
  if (projection.containerId !== containerState.container.id) {
    return false;
  }

  const targetManifest = projection.path.at(-1);
  const targetKek = projection.containerKeks.at(-1);
  if (
    !targetManifest ||
    !targetKek ||
    targetKek.containerId !== projection.containerId ||
    targetKek.accessManifestHash !== targetManifest.manifestHash
  ) {
    return false;
  }

  const expectedAccessStateHash = containerState.record.accessStateHash;
  return (
    typeof expectedAccessStateHash !== "string" ||
    expectedAccessStateHash.length === 0 ||
    targetManifest.manifestHash === expectedAccessStateHash
  );
}

export function getCachedContainerWriterProjection(
  containerState: ContainerState,
): ContainerWriterProjectionResponse | null {
  const projection = containerState.containerWriterProjection ?? null;
  // A projection a verifier refused is fetched again, never reused.
  return projection &&
    !isRejectedDecodedProjection(projection) &&
    cachedProjectionMatchesContainerState({ containerState, projection })
    ? projection
    : null;
}

// A hint can invalidate a container while its load is in flight; each retry
// re-reads the generation, so this only bounds a pathological hint storm.
const MAX_PROJECTION_LOAD_ATTEMPTS = 3;

/**
 * Drop both cached writer projections (the container's and its metadata
 * document's) and advance their shared generation, so an operation that
 * started before this invalidation (and may carry a pre-hint manifest) cannot
 * install its result.
 */
export function invalidateContainerProjections(
  containerState: ContainerState,
): void {
  containerState.containerWriterProjection = null;
  containerState.metadataWriterProjection = null;
  containerState.writerProjectionGeneration =
    projectionGeneration(containerState) + 1;
}

/**
 * Install a container projection an operation fetched or was handed back,
 * unless a hint invalidated the container while that operation ran: its
 * answer may predate the hint, so the slot is left as the hint left it and the
 * next operation fetches fresh.
 */
export function installContainerWriterProjection(
  containerState: ContainerState,
  projection: ContainerWriterProjectionResponse | null,
  capturedGeneration: number,
): void {
  if (projectionGeneration(containerState) !== capturedGeneration) return;
  containerState.containerWriterProjection = projection;
}

/**
 * A caller that can retire passes `stillCurrent`: once it turns false the
 * transport neither renews the session for this read nor delivers its
 * response. Scoped readers still share one fetch and its cached result.
 */
export async function readContainerWriterProjection(
  apiClient: Pick<
    ContainerWorkflowRuntime["apiClient"],
    "getContainerWriterProjection" | "getContainerWriterProjectionResult"
  >,
  containerId: string,
  stillCurrent: (() => boolean) | undefined,
  onFailure?: (failure: {
    readonly code?: string | undefined;
    readonly message: string;
    readonly status: number | null;
  }) => void,
): Promise<ContainerWriterProjectionResponse | null> {
  if (!stillCurrent && !onFailure) {
    return apiClient.getContainerWriterProjection(containerId);
  }
  const result = await apiClient.getContainerWriterProjectionResult(
    containerId,
    stillCurrent ? { stillCurrent } : undefined,
  );
  if (!result.ok) {
    if (stillCurrent?.() !== false) {
      onFailure?.(result);
    }
    return null;
  }
  return stillCurrent?.() === false ? null : result.data;
}

export async function loadContainerWriterProjectionForState(input: {
  containerState: ContainerState;
  runtime: ContainerWorkflowRuntime;
  stillCurrent?: (() => boolean) | undefined;
}): Promise<ContainerWriterProjectionResponse | null> {
  const cachedProjection = getCachedContainerWriterProjection(
    input.containerState,
  );
  if (cachedProjection) {
    return cachedProjection;
  }

  let projection: ContainerWriterProjectionResponse | null = null;
  for (let attempt = 0; attempt < MAX_PROJECTION_LOAD_ATTEMPTS; attempt++) {
    const generation = projectionGeneration(input.containerState);
    projection = await readContainerWriterProjection(
      input.runtime.apiClient,
      input.containerState.container.id,
      input.stillCurrent,
    );
    // A retired read must not clear what a current caller installed.
    if (input.stillCurrent?.() === false) return null;
    if (projectionGeneration(input.containerState) === generation) {
      installContainerWriterProjection(
        input.containerState,
        projection,
        generation,
      );
      return projection;
    }
    // Invalidated while in flight (the api-client entry went with it): this
    // answer may predate the hint, so fetch again instead of caching it.
  }
  return projection;
}

/**
 * Drop every cached writer projection a hint or listing invalidates before hydration
 * lands, so the next share or move fetches a fresh one instead of submitting
 * against a stale manifest and conflicting. Descendants cite the same ancestor
 * manifests in their paths, so the locally known subtree under each invalidated
 * container is dropped too (an unhydrated subtree has nothing cached). Both
 * layers go: the in-memory copies on each container state, and the api-client's
 * cached writer projections that cite an invalidated container. Document
 * projections cite their paths too, so they are found by citation rather than
 * through the links, which live in SQLite; projections citing none of them stay
 * cached (#2395). Each open document store drops its own in-memory copy on the
 * same realtime hint; explicit document pulls obtain fresh projections.
 */
function resolveSubtreeCoverage(
  containersById: RemoteContainerHydrationState["containersById"],
  startId: string,
  inSubtree: Map<string, boolean>,
): void {
  const chain: string[] = [];
  const seenInChain = new Set<string>();
  let cursor: string | null = startId;
  let covered = false;
  while (cursor !== null) {
    const cached = inSubtree.get(cursor);
    if (cached !== undefined) {
      covered = cached;
      break;
    }
    if (seenInChain.has(cursor)) break;
    seenInChain.add(cursor);
    chain.push(cursor);
    cursor = containersById.get(cursor)?.container.parentId ?? null;
  }
  for (const visitedId of chain) {
    inSubtree.set(visitedId, covered);
  }
}

export function invalidateContainerProjectionCaches(
  state: Pick<RemoteContainerHydrationState, "containersById" | "runtime">,
  invalidated: readonly string[],
): void {
  if (invalidated.length === 0) return;
  // Memoize ancestry membership so every container in a large tree is walked
  // at most once (O(N) instead of O(N * depth)).
  const inSubtree = new Map<string, boolean>();
  for (const id of invalidated) {
    inSubtree.set(id, true);
  }
  for (const id of state.containersById.keys()) {
    if (!inSubtree.has(id)) {
      resolveSubtreeCoverage(state.containersById, id, inSubtree);
    }
  }
  for (const [id, covered] of inSubtree) {
    if (!covered) continue;
    const containerState = state.containersById.get(id);
    if (containerState) invalidateContainerProjections(containerState);
  }
  state.runtime.apiClient.evictWriterProjectionsCiting(invalidated);
}
