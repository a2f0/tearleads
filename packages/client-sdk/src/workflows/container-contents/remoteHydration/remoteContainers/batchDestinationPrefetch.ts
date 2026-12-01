import type { PrincipalPolicyOperation } from "../../../principals/principalPolicyService";
import { changesDiscoveryOrder } from "../../documentDiscovery/publicationWatermark";
import {
  type DestinationPrefetchTarget,
  type PrefetchedDestinationProjection,
  prefetchDestinationProjections,
} from "../destination/destinationPrefetch";
import { warmListedContainerPolicies } from "../principalPolicyCache";
import { getApplicableRemoteContainerItems } from "../tombstoneApplication";
import type {
  FetchedContainerParentLanePage,
  FetchedContainerParentLaneResult,
  ListedRemoteContainerPageItem,
  RemoteContainerHydrationState,
} from "../types";
import { selectDestinationPrefetchTargets } from "./applyRemoteContainerPage";
import { loadPausedContainerFilter } from "./organizationSyncPauseFilter";

function collectEligiblePages(
  fetchedPages: ReadonlyArray<FetchedContainerParentLaneResult>,
  state: RemoteContainerHydrationState,
): FetchedContainerParentLanePage[] {
  const eligible: FetchedContainerParentLanePage[] = [];
  for (const page of fetchedPages) {
    if (page.kind !== "page" || page.response.items.length === 0) continue;
    if (
      page.lane.parentId !== null &&
      !state.containersById.has(page.lane.parentId)
    ) {
      continue;
    }
    if (
      changesDiscoveryOrder(
        page.lane.watermark,
        page.response.nextWatermark,
        !!page.lane.continuationCursors,
      )
    ) {
      continue;
    }
    eligible.push(page);
  }
  return eligible;
}

export async function prefetchBatchDestinationProjections(input: {
  readonly fetchedPages: ReadonlyArray<FetchedContainerParentLaneResult>;
  readonly isCurrent?: (() => boolean) | undefined;
  readonly policyOperation: PrincipalPolicyOperation;
  readonly seenContainerObservations: ReadonlyMap<string, string>;
  readonly state: RemoteContainerHydrationState;
}): Promise<ReadonlyMap<string, PrefetchedDestinationProjection> | undefined> {
  const { isCurrent, state } = input;
  if (!state.runtime.apiClient.queryContainerWriterProjections) {
    return undefined;
  }
  const eligiblePages = collectEligiblePages(input.fetchedPages, state);
  if (eligiblePages.length < 2) {
    return undefined;
  }
  const isPaused = await loadPausedContainerFilter(state);
  if (isCurrent?.() === false) return undefined;

  const pageItems = eligiblePages.map((page) => ({
    items: getApplicableRemoteContainerItems(page.response).filter(
      (item) => !isPaused(item),
    ),
    page,
  }));
  const allItems: ListedRemoteContainerPageItem[] = pageItems.flatMap(
    (entry) => entry.items,
  );
  if (allItems.length === 0) return undefined;

  const warmed = await warmListedContainerPolicies(
    allItems,
    state.runtime.principalPolicies.createWarmer({
      operation: input.policyOperation,
      preferLocalCurrent: true,
    }),
    undefined,
    isCurrent,
  );
  if (isCurrent?.() === false) return undefined;
  const warmedIds = new Set(warmed.items.map((item) => item.id));

  const containers: DestinationPrefetchTarget[] = [];
  const seenTargetIds = new Set<string>();
  let includeMetadataDocument = false;
  for (const { items, page } of pageItems) {
    const selected = selectDestinationPrefetchTargets(
      {
        expectedContainerStates: page.expectedContainerStates,
        expectedHydrationTombstones: page.expectedHydrationTombstones,
        isRootLane: page.lane.parentId === null,
        seenContainerObservations: input.seenContainerObservations,
        state,
      },
      items.filter((item) => warmedIds.has(item.id)),
    );
    if (selected.includeMetadataDocument) includeMetadataDocument = true;
    for (const target of selected.containers) {
      if (!seenTargetIds.has(target.id)) {
        seenTargetIds.add(target.id);
        containers.push(target);
      }
    }
  }
  if (containers.length === 0) return undefined;
  return prefetchDestinationProjections({
    containers,
    includeMetadataDocument,
    isCurrent,
    runtime: state.runtime,
  });
}
