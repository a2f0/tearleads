import type { DocumentInfo } from "@tearleads/client-sdk";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useExplorerDocumentInfoEngineChanges } from "../../../../stores/explorer/documentInfoEngineChanges";
import { unknownErrorMessage } from "../../../../utils/unknownErrorMessage";

interface DocumentInfoGeneration {
  readonly load: (localId: string) => Promise<DocumentInfo>;
  readonly localId: string;
}

interface ActiveDocumentInfoRequest extends DocumentInfoGeneration {
  valid: boolean;
}

interface LoadedDocumentInfo {
  readonly info: DocumentInfo;
  readonly localId: string;
}

interface LoadedDocumentInfoError {
  readonly localId: string;
  readonly message: string;
}

function syncGeneration(
  activeRef: { current: ActiveDocumentInfoRequest | null },
  trailingRef: { current: DocumentInfoGeneration | null },
  next: DocumentInfoGeneration,
  launch: (generation: DocumentInfoGeneration) => void,
  clearError: () => void,
): void {
  const active = activeRef.current;
  if (!active) {
    launch(next);
    return;
  }
  if (active.localId !== next.localId) {
    active.valid = false;
    trailingRef.current = null;
    launch(next);
    return;
  }
  if (
    (active.valid && active.load === next.load) ||
    trailingRef.current?.load === next.load
  ) {
    return;
  }
  active.valid = false;
  trailingRef.current = next;
  clearError();
}

/**
 * Serialize refresh generations for one routed document. A generation change
 * invalidates the active response immediately, but waits for that request to
 * settle before issuing one trailing request with the latest loader. Navigating
 * to another document supersedes the old lane and starts immediately.
 */
export function useExplorerDocumentInfo(input: DocumentInfoGeneration) {
  const activeRef = useRef<ActiveDocumentInfoRequest | null>(null);
  const latestInputRef = useRef(input);
  latestInputRef.current = input;
  const mountedRef = useRef(false);
  const trailingRef = useRef<DocumentInfoGeneration | null>(null);
  const [loaded, setLoaded] = useState<LoadedDocumentInfo | null>(null);
  const loadedRef = useRef<LoadedDocumentInfo | null>(null);
  loadedRef.current = loaded;
  const [loadedError, setLoadedError] =
    useState<LoadedDocumentInfoError | null>(null);
  const loadedErrorRef = useRef<LoadedDocumentInfoError | null>(null);
  loadedErrorRef.current = loadedError;
  const [isLoadingDocumentInfo, setIsLoadingDocumentInfo] = useState(false);

  const launch = useCallback(function launch(
    generation: DocumentInfoGeneration,
  ) {
    const active: ActiveDocumentInfoRequest = { ...generation, valid: true };
    activeRef.current = active;
    setIsLoadingDocumentInfo(true);
    setLoadedError(null);

    void Promise.resolve()
      .then(() => generation.load(generation.localId))
      .then((info) => {
        if (mountedRef.current && activeRef.current === active && active.valid)
          setLoaded({ info, localId: generation.localId });
      })
      .catch((error: unknown) => {
        if (mountedRef.current && activeRef.current === active && active.valid)
          setLoadedError({
            localId: generation.localId,
            message: unknownErrorMessage(error),
          });
      })
      .finally(() => {
        if (activeRef.current !== active) return;
        const trailing = trailingRef.current;
        trailingRef.current = null;
        if (trailing?.localId === active.localId) {
          launch(trailing);
          return;
        }
        activeRef.current = null;
        if (mountedRef.current) setIsLoadingDocumentInfo(false);
      });
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Invalidate a superseded request before paint so its resolution cannot
  // briefly render between the freshness render and passive-effect flushing.
  useLayoutEffect(() => {
    syncGeneration(
      activeRef,
      trailingRef,
      { load: input.load, localId: input.localId },
      launch,
      () => setLoadedError(null),
    );
  }, [input.load, input.localId, launch]);

  const scheduleEngineRefresh = useCallback(() => {
    const next = {
      load: latestInputRef.current.load,
      localId: latestInputRef.current.localId,
    };
    const active = activeRef.current;
    if (!active) {
      launch(next);
      return;
    }
    if (active.localId === next.localId) {
      // Keep the in-flight request valid so it still publishes while writes
      // stream in, then follow up with one trailing reload.
      trailingRef.current = next;
    }
  }, [launch]);

  useExplorerDocumentInfoEngineChanges({
    getLoadedLocal: () =>
      loadedRef.current?.localId === latestInputRef.current.localId
        ? loadedRef.current.info.local
        : null,
    hasError: () =>
      loadedErrorRef.current?.localId === latestInputRef.current.localId,
    localId: input.localId,
    onChange: scheduleEngineRefresh,
  });

  const documentInfo = loaded?.localId === input.localId ? loaded.info : null;
  const documentInfoError =
    loadedError?.localId === input.localId ? loadedError.message : null;
  return { documentInfo, documentInfoError, isLoadingDocumentInfo };
}
