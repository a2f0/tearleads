import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import {
  type DocumentFindInitialQueryContextValue,
  normalizeSearchQueryForDocumentFind,
} from "../../../document-types/shared/find/DocumentFindInitialQuery";
import { useOptionalMiniAppMessage } from "../../shared/bus/bus";
import type { ExplorerMiniAppMessage } from "../messages";

type DocumentFindHandoffState =
  | { readonly status: "idle" }
  | {
      readonly localId: string;
      readonly query: string;
      readonly requestId: number;
      readonly status: "queued";
    }
  | {
      readonly localId: string;
      readonly query: string;
      readonly requestId: number;
      readonly status: "delivering";
    };

type DocumentFindHandoffEvent =
  | {
      readonly localId: string;
      readonly query: string;
      readonly requestId: number;
      readonly selectedDocumentId: string | null;
      readonly type: "requested";
    }
  | {
      readonly selectedDocumentId: string | null;
      readonly type: "selection-changed";
    }
  | { readonly requestId: number; readonly type: "consumed" };

const IDLE_HANDOFF_STATE: DocumentFindHandoffState = { status: "idle" };

function transitionHandoffOnSelectionChange(
  state: DocumentFindHandoffState,
  selectedDocumentId: string | null,
): DocumentFindHandoffState {
  if (state.status === "idle") {
    return state;
  }
  if (state.status === "delivering") {
    // Leaving the target document (even back to a folder where selection is
    // null) drops an unconsumed handoff so reopening it later starts clean.
    return selectedDocumentId === state.localId ? state : IDLE_HANDOFF_STATE;
  }
  if (selectedDocumentId === state.localId) {
    return { ...state, status: "delivering" };
  }
  return selectedDocumentId === null ? state : IDLE_HANDOFF_STATE;
}

function transitionDocumentFindHandoff(
  state: DocumentFindHandoffState,
  event: DocumentFindHandoffEvent,
): DocumentFindHandoffState {
  switch (event.type) {
    case "requested":
      return {
        localId: event.localId,
        query: event.query,
        requestId: event.requestId,
        status:
          event.selectedDocumentId === event.localId ? "delivering" : "queued",
      };
    case "selection-changed":
      return transitionHandoffOnSelectionChange(
        state,
        event.selectedDocumentId,
      );
    case "consumed":
      return state.status !== "idle" && state.requestId === event.requestId
        ? IDLE_HANDOFF_STATE
        : state;
  }
}

function isOpenDocumentFindMessage(message: ExplorerMiniAppMessage): boolean {
  return message.type === "open-document-find";
}

/**
 * Explicit state machine tracking a one-shot in-document Find handoff targeting
 * a specific document in Explorer — from Global Search over the mini-app bus or
 * Explorer's inline folder search.
 */
export function useExplorerDocumentFindHandoff(
  selectedDocumentId: string | null,
): {
  readonly initialFindQuery: DocumentFindInitialQueryContextValue | null;
  readonly requestDocumentFind: (localId: string, rawQuery: string) => void;
} {
  const [state, dispatch] = useReducer(
    transitionDocumentFindHandoff,
    IDLE_HANDOFF_STATE,
  );
  const nextRequestIdRef = useRef(0);
  const selectedDocumentIdRef = useRef<string | null>(selectedDocumentId);
  selectedDocumentIdRef.current = selectedDocumentId;
  const previousSelectedIdRef = useRef<string | null>(selectedDocumentId);

  const requestDocumentFind = useCallback(
    (localId: string, rawQuery: string) => {
      const query = normalizeSearchQueryForDocumentFind(rawQuery);
      if (query.length === 0) {
        return;
      }
      nextRequestIdRef.current += 1;
      dispatch({
        localId,
        query,
        requestId: nextRequestIdRef.current,
        selectedDocumentId: selectedDocumentIdRef.current,
        type: "requested",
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

  useEffect(() => {
    if (previousSelectedIdRef.current !== selectedDocumentId) {
      previousSelectedIdRef.current = selectedDocumentId;
      dispatch({ selectedDocumentId, type: "selection-changed" });
    }
  }, [selectedDocumentId]);

  const consume = useCallback((requestId: number) => {
    dispatch({ requestId, type: "consumed" });
  }, []);

  const initialFindQuery = useMemo<DocumentFindInitialQueryContextValue | null>(
    () =>
      state.status !== "idle" && selectedDocumentId === state.localId
        ? {
            consume,
            request: {
              query: state.query,
              requestId: state.requestId,
            },
          }
        : null,
    [consume, selectedDocumentId, state],
  );

  return { initialFindQuery, requestDocumentFind };
}
