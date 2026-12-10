import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type DocumentFindInitialQueryContextValue,
  normalizeSearchQueryForDocumentFind,
} from "../../../document-types/shared/find/DocumentFindInitialQuery";
import { useOptionalMiniAppMessage } from "../../shared/bus/bus";
import type { ExplorerMiniAppMessage } from "../messages";

interface PendingDocumentFindHandoff {
  readonly localId: string;
  readonly query: string;
  readonly requestId: number;
}

function isOpenDocumentFindMessage(message: ExplorerMiniAppMessage): boolean {
  return message.type === "open-document-find";
}

/**
 * Tracks a one-shot in-document Find handoff targeting a specific document in
 * Explorer — either from Global Search over the mini-app bus or from Explorer's
 * own inline folder search — and exposes a `DocumentFindInitialQueryContextValue`
 * only while that target document is the active selection.
 */
export function useExplorerDocumentFindHandoff(
  selectedDocumentId: string | null,
): {
  readonly initialFindQuery: DocumentFindInitialQueryContextValue | null;
  readonly requestDocumentFind: (localId: string, rawQuery: string) => void;
} {
  const [pending, setPending] = useState<PendingDocumentFindHandoff | null>(
    null,
  );
  const nextRequestIdRef = useRef(0);
  const previousSelectedIdRef = useRef<string | null>(selectedDocumentId);

  const requestDocumentFind = useCallback(
    (localId: string, rawQuery: string) => {
      const query = normalizeSearchQueryForDocumentFind(rawQuery);
      if (query.length === 0) {
        return;
      }
      nextRequestIdRef.current += 1;
      setPending({
        localId,
        query,
        requestId: nextRequestIdRef.current,
      });
    },
    [],
  );

  const handleBusMessage = useCallback(
    (message: ExplorerMiniAppMessage) => {
      if (message.type !== "open-document-find") {
        return;
      }
      requestDocumentFind(message.localId, message.query);
    },
    [requestDocumentFind],
  );

  useOptionalMiniAppMessage(
    "explorer",
    handleBusMessage,
    isOpenDocumentFindMessage,
  );

  // If the user explicitly navigates to a different document before a queued
  // handoff is consumed, drop the stale request so it never fires later.
  useEffect(() => {
    const previousId = previousSelectedIdRef.current;
    previousSelectedIdRef.current = selectedDocumentId;
    if (
      previousId !== selectedDocumentId &&
      selectedDocumentId !== null &&
      pending !== null &&
      pending.localId !== selectedDocumentId
    ) {
      setPending(null);
    }
  }, [pending, selectedDocumentId]);

  const consume = useCallback((requestId: number) => {
    setPending((current) =>
      current !== null && current.requestId === requestId ? null : current,
    );
  }, []);

  const initialFindQuery = useMemo<DocumentFindInitialQueryContextValue | null>(
    () =>
      pending !== null && selectedDocumentId === pending.localId
        ? {
            consume,
            request: {
              query: pending.query,
              requestId: pending.requestId,
            },
          }
        : null,
    [consume, pending, selectedDocumentId],
  );

  return { initialFindQuery, requestDocumentFind };
}
