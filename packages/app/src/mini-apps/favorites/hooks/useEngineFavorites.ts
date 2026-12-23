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
 * unsent work comes from the write queue that the Sync Status tray app keeps
 * read for the scope, so it costs no scan of its own.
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
  const queue = useQueueRead(
    getOrCreatePendingWriteQueueStore(domainScope),
    projected && dbStatus === "ready" ? documentQueries : null,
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
