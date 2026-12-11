import type {
  EngineSliceParamsMap,
  EngineSliceStateMap,
  EngineSliceView,
  RecoverySummary,
} from "@tearleads/client-sdk";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

/**
 * Subscribes to the live SQLite-backed Rust `"sync-queues"` ViewModel slice
 * when `EngineProvider` has an open `EngineClient`, or returns `null` in
 * legacy mode.
 */
export function useSyncQueuesEngineSlice(
  params?: EngineSliceParamsMap["sync-queues"],
): EngineSliceView<"sync-queues"> | null {
  return useOptionalEngineSlice("sync-queues", params);
}

function isPendingFolderMoveIntent(
  intent: EngineSliceStateMap["sync-queues"]["intents"][number],
): boolean {
  const isContainerMove =
    intent.lane === "container-move" || intent.intentType === "container.move";
  const isActive =
    intent.syncStatus === "pending" || intent.syncStatus === "blocked";
  return isContainerMove && isActive;
}

/**
 * Projects a live Rust `"sync-queues"` slice snapshot into the shared
 * {@link RecoverySummary} shape consumed by Explorer, Sync Status, and System
 * Monitor.
 */
export function projectSyncQueuesEngineRecoverySummary(
  state: EngineSliceStateMap["sync-queues"],
  input: {
    readonly accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
    readonly currentOrganizationId: string | null;
  },
): RecoverySummary {
  const accessibleSet =
    input.accessibleOrganizationIds !== undefined &&
    input.accessibleOrganizationIds.length > 0
      ? new Set(input.accessibleOrganizationIds)
      : input.currentOrganizationId
        ? new Set([input.currentOrganizationId])
        : null;

  let activeNotices = 0;
  let detachedNotices = 0;
  for (const notice of state.notices) {
    const organizationId = notice.organizationId;
    if (
      accessibleSet !== null &&
      organizationId !== null &&
      organizationId.length > 0 &&
      !accessibleSet.has(organizationId)
    ) {
      detachedNotices += 1;
    } else {
      activeNotices += 1;
    }
  }

  let pendingFolderMoveCount = 0;
  for (const intent of state.intents) {
    if (isPendingFolderMoveIntent(intent)) {
      pendingFolderMoveCount += 1;
    }
  }

  const noticeCount = activeNotices + detachedNotices;
  const activeOrgItemCount = activeNotices + pendingFolderMoveCount;
  const detachedOrgItemCount = detachedNotices;

  return {
    activeOrgItemCount,
    detachedOrgItemCount,
    noticeCount,
    orphanedDocumentCount: 0,
    pendingFolderMoveCount,
    retainedFolderCount: 0,
    totalCount: noticeCount + pendingFolderMoveCount,
  };
}
