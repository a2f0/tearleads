import type { ContainerDocumentQueries } from "@tearleads/client-sdk";
import { useMemo } from "react";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import type { FavoritesContextValue } from "../../../stores/favorites/FavoritesProvider";
import { getQueueItems } from "../../../stores/sync-queues/queueReadMachine";
import { getOrCreatePendingWriteQueueStore } from "../../../stores/sync-queues/syncQueueStores";
import { useQueueRead } from "../../../stores/sync-queues/useQueueRead";
import { withQueuedSyncStates } from "./favoriteSyncState";
import { projectFavoritesEngineSlice } from "./projectFavoritesEngineSlice";

/**
 * What the engine says of the favorites, or null without an engine. The notes'
 * unsent work comes from the scope's shared write queue, which the Sync Status
 * tray app reads too. The user can turn that app off, so the queue is watched
 * here only while there are notes to show.
 */
export function useEngineFavorites(input: {
  readonly dbStatus: RuntimeSnapshot["infra"]["dbStatus"];
  readonly documentQueries: ContainerDocumentQueries;
  readonly domainScope: RuntimeSnapshot["state"]["domainScope"];
  readonly engineSlice: FavoritesContextValue["engineSlice"];
}): ReturnType<typeof projectFavoritesEngineSlice> {
  const { dbStatus, documentQueries, domainScope, engineSlice } = input;
  const projected = useMemo(
    () => projectFavoritesEngineSlice(engineSlice),
    [engineSlice],
  );
  const hasNotes = (projected?.documentsByLocalId.size ?? 0) > 0;
  const queue = useQueueRead(
    getOrCreatePendingWriteQueueStore(domainScope),
    hasNotes && dbStatus === "ready" ? documentQueries : null,
  );
  return useMemo(
    () =>
      projected && {
        ...projected,
        documentsByLocalId: withQueuedSyncStates(
          projected.documentsByLocalId,
          getQueueItems(queue),
        ),
      },
    [projected, queue],
  );
}
