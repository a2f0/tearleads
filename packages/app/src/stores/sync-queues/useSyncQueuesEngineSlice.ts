import type {
  EngineSliceParamsMap,
  EngineSliceStateMap,
  EngineSliceView,
  RecoverySummary,
} from "@tearleads/client-sdk";
import { countOrgScopedItems } from "../../providers/engine/engineDocumentQueries";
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
    readonly orphanedDocumentCount?: number | undefined;
    readonly recoveryFolders?:
      | ReadonlyArray<{ readonly organizationId: string }>
      | undefined;
  },
): RecoverySummary {
  const accessibleSet = input.accessibleOrganizationIds?.length
    ? new Set(input.accessibleOrganizationIds)
    : input.currentOrganizationId
      ? new Set([input.currentOrganizationId])
      : null;

  const notices = countOrgScopedItems(
    state.notices.map((n) => n.organizationId),
    accessibleSet,
  );
  const folders = countOrgScopedItems(
    (input.recoveryFolders ?? []).map((f) => f.organizationId),
    accessibleSet,
  );
  const pendingFolderMoveCount = state.intents.filter(
    isPendingFolderMoveIntent,
  ).length;
  const noticeCount = notices.active + notices.detached;
  const orphanedDocumentCount =
    input.orphanedDocumentCount ?? state.orphanedDocumentCount ?? 0;
  // The compact `"sync-queues"` slice carries an aggregate `recoveryFolderCount`
  // without per-folder organization IDs; when the caller has not yet fetched
  // `listRecoveryFolders`, keep `retainedFolderCount` visible under the partial
  // summary without misclassifying unknown-org folders as detached.
  const sliceRecoveryFolders =
    input.recoveryFolders === undefined ? (state.recoveryFolderCount ?? 0) : 0;
  const retainedFolderCount =
    input.recoveryFolders === undefined
      ? sliceRecoveryFolders
      : folders.active + folders.detached;

  return {
    activeOrgItemCount:
      notices.active +
      folders.active +
      sliceRecoveryFolders +
      orphanedDocumentCount +
      pendingFolderMoveCount,
    detachedOrgItemCount: notices.detached + folders.detached,
    noticeCount,
    orphanedDocumentCount,
    pendingFolderMoveCount,
    retainedFolderCount,
    totalCount:
      noticeCount +
      orphanedDocumentCount +
      pendingFolderMoveCount +
      retainedFolderCount,
  };
}
