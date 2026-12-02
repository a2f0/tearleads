import type {
  DocumentIndexes,
  DocumentIndexName,
  DocumentIndexSnapshot,
} from "@tearleads/client-sdk";
import { useEffect } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useRuntimeScopedMemo } from "../../../providers/sdk/useRuntimeScopedMemo";
import { useTearleadsExternalValue } from "../../../providers/sdk/useTearleadsSubscription";

/**
 * The active scope's local document indexes, retained while the caller is
 * mounted. The app shell already retains them for the whole session; this
 * keeps a mini-app's indexes current wherever it renders.
 */
export function useDocumentIndexes(): DocumentIndexes {
  const tearleads = useTearleads();
  const scopeKey = useTearleadsRuntime().state.domainScope;
  const documentIndexes = useRuntimeScopedMemo(
    () => tearleads.deviceFirst.open().documentIndexes,
    [scopeKey, tearleads],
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
