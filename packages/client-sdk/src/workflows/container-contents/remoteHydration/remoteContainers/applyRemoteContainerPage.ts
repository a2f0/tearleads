import {
  heldContainerBinding,
  listingRepeatsHeldOrdinaryBinding,
} from "../../../../data/persistence/container-contents/containerBinding";
import type { PrincipalPolicyOperation } from "../../../principals/principalPolicyService";
import {
  type DestinationPrefetchTarget,
  type PrefetchedDestinationProjection,
  prefetchDestinationProjections,
} from "../destination/destinationPrefetch";
import { cachedDestinationRole } from "../destination/destinationRoleCache";
import { warmListedContainerPolicies } from "../principalPolicyCache";
import type {
  ContainerChildIndex,
  ExpectedContainerState,
  FetchedContainerParentLanePage,
  HydrationOutcome,
  ListedRemoteContainerPageItem,
  QueueContainerParentLane,
  ReconnectPages,
  RemoteContainerHydrationHost,
  RemoteContainerHydrationState,
} from "../types";
import { containerStructuralStateMatchesFingerprint } from "./containerStateFingerprint";
import {
  listRemoteContainerIdsWithPendingMetadataUpdates,
  listRemoteContainerIdsWithPendingStructuralIntents,
  upsertIsolatedRemoteContainerState,
} from "./remoteContainerState";

/** A retryable lane takes precedence over a refused proof elsewhere in the crawl. */
export function combineHydrationOutcomes(
  a: HydrationOutcome,
  b: HydrationOutcome,
): HydrationOutcome {
  if (a === "retry" || b === "retry") return "retry";
  if (a === "refused" || b === "refused") return "refused";
  return "complete";
}

// Re-checked inside the commit: a pause from another device can land after
// the page was filtered, and its cleanup may already have run.
function currentUnlessPaused(
  input: {
    isCurrent?: (() => boolean) | undefined;
    isPaused: (container: ListedRemoteContainerPageItem) => boolean;
  },
  container: ListedRemoteContainerPageItem,
): () => boolean {
  return () => input.isCurrent?.() !== false && !input.isPaused(container);
}

function canReuseSeenObservation(
  seenContainerObservations: ReadonlyMap<string, string>,
  state: RemoteContainerHydrationState,
  containerId: string,
  observation: string,
  isRootLane: boolean | undefined,
): boolean {
  const heldState = state.containersById.get(containerId);
  return (
    heldState !== undefined &&
    seenContainerObservations.get(containerId) === observation &&
    (!isRootLane || heldState.container.rootLaneMember === true)
  );
}

/** The local structural state still matches the fingerprint the listing was read at. */
function matchesListedState(
  state: RemoteContainerHydrationState,
  expectedContainerStates: ReadonlyMap<string, ExpectedContainerState>,
  containerId: string,
): boolean {
  const expected = expectedContainerStates.get(containerId);
  return containerStructuralStateMatchesFingerprint({
    currentState: state.containersById.get(containerId),
    expectedFingerprint: expected?.fingerprint,
    expectedStructuralFingerprint: expected?.structuralFingerprint,
  });
}

type ApplyRemoteContainerPageInput = {
  batchPrefetchedProjections?:
    | ReadonlyMap<string, PrefetchedDestinationProjection>
    | undefined;
  reconnect?: ReconnectPages | undefined;
  childIdsByParentId: ContainerChildIndex;
  expectedContainerStates: ReadonlyMap<string, ExpectedContainerState>;
  expectedHydrationTombstones: FetchedContainerParentLanePage["expectedHydrationTombstones"];
  host: RemoteContainerHydrationHost;
  isCurrent?: (() => boolean) | undefined;
  isPaused: (container: ListedRemoteContainerPageItem) => boolean;
  isRootLane?: boolean | undefined;
  items: ReadonlyArray<ListedRemoteContainerPageItem>;
  /** The hydration pass's token: its pages share one directory discovery. */
  policyOperation: PrincipalPolicyOperation;
  queueParentLane: QueueContainerParentLane;
  seenContainerObservations: Map<string, string>;
  state: RemoteContainerHydrationState;
};

function canPrefetchHeldContainer(
  held: NonNullable<
    ReturnType<RemoteContainerHydrationState["containersById"]["get"]>
  >,
  item: ListedRemoteContainerPageItem,
): boolean {
  return !(
    (held.container.serverUpdatedAt != null &&
      held.container.serverUpdatedAt > item.updatedAt) ||
    held.record.accessStateHash !== item.metadataAccessStateHash ||
    (held.container.effectiveAccessLevel ?? "read") !==
      item.effectiveAccessLevel ||
    listingRepeatsHeldOrdinaryBinding(heldContainerBinding(held), item)
  );
}

export function selectDestinationPrefetchTargets(
  input: Pick<
    ApplyRemoteContainerPageInput,
    "expectedContainerStates" | "expectedHydrationTombstones" | "isRootLane"
  > & {
    readonly seenContainerObservations: ReadonlyMap<string, string>;
    readonly state: RemoteContainerHydrationState;
  },
  items: ReadonlyArray<ListedRemoteContainerPageItem>,
): {
  readonly containers: DestinationPrefetchTarget[];
  readonly includeMetadataDocument: boolean;
} {
  const { seenContainerObservations, state } = input;
  const containers: DestinationPrefetchTarget[] = [];
  let includeMetadataDocument = false;
  for (const item of items) {
    if (
      canReuseSeenObservation(
        seenContainerObservations,
        state,
        item.id,
        JSON.stringify(item),
        input.isRootLane,
      ) ||
      !matchesListedState(state, input.expectedContainerStates, item.id) ||
      input.expectedHydrationTombstones.get(item.id)
    ) {
      continue;
    }
    const cached = cachedDestinationRole(state.runtime.infra.execSql, item);
    if (cached && !(cached.parentId === undefined && item.parentId === null)) {
      continue;
    }
    const held = state.containersById.get(item.id);
    if (!held) {
      containers.push(item);
      includeMetadataDocument = true;
      continue;
    }
    if (!canPrefetchHeldContainer(held, item)) {
      continue;
    }
    containers.push({ id: item.id, stored: true });
    if (held.record.metadataUpdates === "" && item.metadataUpdateCount > 0) {
      includeMetadataDocument = true;
    }
  }
  return { containers, includeMetadataDocument };
}

function filterCurrentBatchPrefetch(
  batchPrefetched:
    | ReadonlyMap<string, PrefetchedDestinationProjection>
    | undefined,
  eligibleTargets: ReadonlyArray<DestinationPrefetchTarget>,
): Map<string, PrefetchedDestinationProjection> {
  const valid = new Map<string, PrefetchedDestinationProjection>();
  if (!batchPrefetched) return valid;
  const eligibleIds = new Set(eligibleTargets.map((target) => target.id));
  for (const [id, entry] of batchPrefetched) {
    if (!eligibleIds.has(id) || entry.isContainerCurrent?.() === false) {
      continue;
    }
    valid.set(
      id,
      entry.isMetadataCurrent?.() === false
        ? {
            isContainerCurrent: entry.isContainerCurrent,
            projection: entry.projection,
          }
        : entry,
    );
  }
  return valid;
}

async function prepareRemoteContainerPage(
  input: ApplyRemoteContainerPageInput,
) {
  const { state } = input;
  const { items, outcome } = await warmListedContainerPolicies(
    input.items,
    state.runtime.principalPolicies.createWarmer({
      operation: input.policyOperation,
      preferLocalCurrent: true,
    }),
    input.reconnect?.recordManualError,
    input.isCurrent,
  );
  if (input.isCurrent?.() === false) return null;
  const [
    containerIdsWithPendingMetadataUpdates,
    containerIdsWithPendingStructuralIntents,
  ] = await Promise.all([
    listRemoteContainerIdsWithPendingMetadataUpdates({
      remoteContainers: items,
      state,
    }),
    listRemoteContainerIdsWithPendingStructuralIntents({
      remoteContainers: items,
      state,
    }),
  ]);
  if (input.isCurrent?.() === false) return null;
  const prefetch = selectDestinationPrefetchTargets(input, items);
  // Re-check batch-prefetched entries against post-earlier-page state and
  // projection invalidation stamps before reusing them.
  const validBatchPrefetched = filterCurrentBatchPrefetch(
    input.batchPrefetchedProjections,
    prefetch.containers,
  );
  const unprefetched = prefetch.containers.filter(
    (target) => !validBatchPrefetched.has(target.id),
  );
  const pagePrefetched = await prefetchDestinationProjections({
    containers: unprefetched,
    includeMetadataDocument: prefetch.includeMetadataDocument,
    isCurrent: input.isCurrent,
    runtime: state.runtime,
  });
  const prefetchedProjections =
    pagePrefetched.size === 0
      ? validBatchPrefetched
      : new Map([...validBatchPrefetched, ...pagePrefetched]);
  return {
    containerIdsWithPendingMetadataUpdates,
    containerIdsWithPendingStructuralIntents,
    items,
    outcome,
    prefetchedProjections,
  };
}

export async function applyRemoteContainerPage(
  input: ApplyRemoteContainerPageInput,
): Promise<{ changedCount: number; outcome: HydrationOutcome }> {
  const prepared = await prepareRemoteContainerPage(input);
  if (!prepared) {
    return { changedCount: 0, outcome: "retry" };
  }
  const { seenContainerObservations, state } = input;
  let hydratedCount = 0;
  let outcome: HydrationOutcome = prepared.outcome;
  for (const container of prepared.items) {
    if (input.isCurrent?.() === false) {
      return { changedCount: hydratedCount, outcome: "retry" };
    }
    const observation = JSON.stringify(container);
    if (
      canReuseSeenObservation(
        seenContainerObservations,
        state,
        container.id,
        observation,
        input.isRootLane,
      )
    ) {
      input.queueParentLane(container.id, container);
      continue;
    }
    if (
      !matchesListedState(state, input.expectedContainerStates, container.id)
    ) {
      outcome = "retry";
      continue;
    }
    let failure: HydrationOutcome = "retry";
    const upserted = await upsertIsolatedRemoteContainerState(
      {
        childIdsByParentId: input.childIdsByParentId,
        containerIdsWithPendingMetadataUpdates:
          prepared.containerIdsWithPendingMetadataUpdates,
        containerIdsWithPendingStructuralIntents:
          prepared.containerIdsWithPendingStructuralIntents,
        host: input.host,
        isCurrent: currentUnlessPaused(input, container),
        isRootLane: input.isRootLane,
        expectedHydrationTombstone:
          input.expectedHydrationTombstones.get(container.id) ?? null,
        policyOperation: input.policyOperation,
        prefetchedProjection: prepared.prefetchedProjections.get(container.id),
        remoteContainer: container,
        state,
      },
      (failedOutcome) => {
        failure = failedOutcome;
      },
      input.reconnect?.recordManualError,
    );
    if (!upserted) {
      outcome = combineHydrationOutcomes(outcome, failure);
      continue;
    }
    seenContainerObservations.set(container.id, observation);
    hydratedCount += 1;
    if (input.isCurrent?.() === false) {
      return { changedCount: hydratedCount, outcome: "retry" };
    }
    input.queueParentLane(container.id, container);
  }

  return { changedCount: hydratedCount, outcome };
}
