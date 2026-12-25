import { useEffect, useRef } from "react";
import { subscribeEngineDocumentListChanges } from "../../providers/engine/useEngineSlice";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  type DocumentInfoLocalDetails,
  type DocumentInfoRefreshState,
  INITIAL_DOCUMENT_INFO_REFRESH_STATE,
  transitionDocumentInfoRefresh,
} from "./documentInfoRefreshMachine";

const DOCUMENT_INFO_CHANGE_COALESCE_MS = 200;

/**
 * Coalesces workspace-wide engine document/attachment invalidations while a
 * Document Info panel is mounted, checking local SQLite metadata for `localId`
 * before signaling a reload so edits to other documents do not refetch Info.
 */
export function useExplorerDocumentInfoEngineChanges(input: {
  readonly getLoadedLocal: () => DocumentInfoLocalDetails | null;
  readonly hasError: () => boolean;
  readonly localId: string;
  readonly onChange: () => void;
}): void {
  const { getLoadedLocal, hasError, localId, onChange } = input;
  const engineClient = useIdentityEngineClient();
  const callbacksRef = useRef({ getLoadedLocal, hasError, onChange });
  callbacksRef.current = { getLoadedLocal, hasError, onChange };

  useEffect(() => {
    if (!engineClient) {
      return undefined;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let state: DocumentInfoRefreshState = INITIAL_DOCUMENT_INFO_REFRESH_STATE;

    const readSummary = () =>
      engineClient
        .dispatch({
          localId,
          method: "loadDocumentSummary",
          requireHydrated: false,
        })
        .catch(() => null);

    // Capture the local SQLite baseline immediately on mount so even a failed
    // first load detects a real change on the very next invalidation.
    void readSummary().then((res) => {
      if (cancelled || res?.kind !== "documentSummary") {
        return;
      }
      state = transitionDocumentInfoRefresh(state, {
        summary: res.document,
        type: "baseline-captured",
      }).state;
    });

    const inspect = async () => {
      if (
        !callbacksRef.current.getLoadedLocal() &&
        !callbacksRef.current.hasError()
      ) {
        callbacksRef.current.onChange();
        return;
      }
      const res = await readSummary();
      if (cancelled || res?.kind !== "documentSummary") {
        return;
      }
      const next = transitionDocumentInfoRefresh(state, {
        hasError: callbacksRef.current.hasError(),
        loadedLocal: callbacksRef.current.getLoadedLocal(),
        summary: res.document,
        type: "summary-inspected",
      });
      state = next.state;
      if (next.reload) {
        callbacksRef.current.onChange();
      }
    };

    const unsubscribe = subscribeEngineDocumentListChanges(engineClient, () => {
      if (timer !== null) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (!cancelled) {
          void inspect();
        }
      }, DOCUMENT_INFO_CHANGE_COALESCE_MS);
    });
    return () => {
      cancelled = true;
      unsubscribe();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [engineClient, localId]);
}
