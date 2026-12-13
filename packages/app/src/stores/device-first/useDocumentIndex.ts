import {
  type DocumentIndexes,
  type DocumentIndexName,
  type DocumentIndexSnapshot,
  getOrCreateDomainSyncCoordinator,
} from "@tearleads/client-sdk";
import { useEffect, useMemo } from "react";
import { useOptionalEngineHost } from "../../providers/engine/EngineProvider";
import { getOrCreateEngineDocumentIndexes } from "../../providers/engine/engineDocumentIndexes";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalValue } from "../../providers/sdk/useTearleadsSubscription";

/**
 * The active scope's local document indexes, retained while the caller is
 * mounted. The app shell already retains them for the whole session; this
 * keeps a mini-app's indexes current wherever it renders.
 */
export function useDocumentIndexes(): DocumentIndexes {
  const tearleads = useTearleads();
  const engineClient = useOptionalEngineHost()?.client ?? null;
  const domainScope = useTearleadsRuntime().state.domainScope;
  const coordinator = getOrCreateDomainSyncCoordinator(domainScope);
  // Disposal retires the scope's device-first handle, and its indexes with
  // it, while the scope stays mounted; reopen when it does.
  useTearleadsExternalValue(coordinator.subscribe, coordinator.isDisposed);
  const documentIndexes = useMemo(
    () =>
      engineClient
        ? getOrCreateEngineDocumentIndexes(engineClient, tearleads.logError)
        : tearleads.deviceFirst.open().documentIndexes,
    [coordinator, engineClient, tearleads],
  );
  useEffect(() => documentIndexes.retain(), [documentIndexes]);
  return documentIndexes;
}

/**
 * One local document index: its indexing state, and a revision that advances
 * whenever queries over it should run again.
 */
export function useDocumentIndex(
  name: DocumentIndexName,
): DocumentIndexSnapshot {
  const documentIndexes = useDocumentIndexes();
  return useTearleadsExternalValue(
    documentIndexes.subscribe,
    () => documentIndexes.getSnapshot()[name],
  );
}
