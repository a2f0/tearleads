import type { ListContainersResponse } from "@tearleads/validators/response";
import { ContainerSyncWatermarkRepository } from "../../../../data/persistence/container-contents/containerSyncWatermarkPersistence";
import type { ContainerSyncWatermarkLane } from "../../containerPersistence";
import type { RemoteContainerHydrationState } from "../types";

export interface QueuedParentLaneFetch {
  readonly response: Pick<ListContainersResponse, "hasMore" | "nextWatermark">;
  readonly syncLane: ContainerSyncWatermarkLane;
}

export async function markContainerParentLanesFetched(input: {
  entries: ReadonlyArray<QueuedParentLaneFetch>;
  isCurrent?: (() => boolean) | undefined;
  state: RemoteContainerHydrationState;
}): Promise<boolean> {
  const { entries, state } = input;
  if (entries.length === 0) return true;
  for (const { response } of entries) {
    if (response.hasMore && !response.nextWatermark) {
      return false;
    }
  }

  // A check marker suppresses startup polling, so record it only after the
  // server confirms a parent lane is fully drained. Batching all drained/paged
  // lanes of one crawl response commits them in a single guarded transaction.
  const recorded = await new ContainerSyncWatermarkRepository(
    state.runtime.infra.execSql,
  ).recordLaneFetches(
    entries.map(({ response, syncLane }) => ({
      fetch: { checked: !response.hasMore, watermark: response.nextWatermark },
      lane: syncLane,
    })),
    { stillCurrent: input.isCurrent },
  );
  if (!recorded || input.isCurrent?.() === false) {
    return false;
  }
  for (const { response, syncLane } of entries) {
    if (
      !response.hasMore &&
      syncLane.kind === "container_parent" &&
      syncLane.parentId === null
    ) {
      state.rootLaneHydrated = true;
    }
  }
  return true;
}

export async function markContainerParentLaneFetched(input: {
  isCurrent?: (() => boolean) | undefined;
  response: ListContainersResponse;
  state: RemoteContainerHydrationState;
  syncLane: ContainerSyncWatermarkLane;
}): Promise<boolean> {
  return markContainerParentLanesFetched({
    entries: [{ response: input.response, syncLane: input.syncLane }],
    isCurrent: input.isCurrent,
    state: input.state,
  });
}
