import {
  type Dispatch,
  type RefObject,
  useCallback,
  useReducer,
  useRef,
  useState,
} from "react";
import type { DocumentFindCloseReason } from "./DocumentFindBar";
import { useDocumentFindSuppressed } from "./DocumentFindScope";
import {
  type DocumentFindEvent,
  type DocumentFindState,
  INITIAL_DOCUMENT_FIND_STATE,
  transitionDocumentFind,
} from "./documentFindMachine";

/**
 * Adjust state during render so a switched document drops Find in the same
 * commit, without flashing the Find bar or suppressing a new note's auto-focus.
 */
export function useResetFindOnDocumentSwitch(
  documentKey: unknown,
  dispatch: Dispatch<DocumentFindEvent>,
): void {
  const [trackedDocumentKey, setTrackedDocumentKey] = useState(documentKey);
  if (!Object.is(trackedDocumentKey, documentKey)) {
    setTrackedDocumentKey(documentKey);
    dispatch({ type: "document-switched" });
  }
}

/**
 * Find's state for a viewer that holds the text itself: Find closes when it is
 * disabled or suppressed, and when another document is shown.
 */
export function useViewerFindState(params: {
  readonly documentKey: unknown;
  readonly enabled: boolean;
}) {
  const suppressed = useDocumentFindSuppressed();
  const available = params.enabled && !suppressed;
  const [state, dispatch] = useReducer(
    transitionDocumentFind,
    INITIAL_DOCUMENT_FIND_STATE,
  );
  useResetFindOnDocumentSwitch(params.documentKey, dispatch);
  if (!available && state.status === "open") {
    dispatch({ type: "closed" });
  }
  const stateRef = useRef(state);
  stateRef.current = state;
  return { available, dispatch, state, stateRef };
}

/** What Find's bar shows of a viewer's state: nothing found while closed. */
export function viewerFindModel(state: DocumentFindState, available: boolean) {
  const open = available && state.status === "open" ? state : null;
  return {
    activeIndex: open?.activeIndex ?? -1,
    available,
    focusRevision: open?.focusRevision ?? 0,
    isOpen: open !== null,
    matchCase: state.matchCase,
    matchCount: open?.matchCount ?? 0,
    pending: open?.pending ?? false,
    query: open?.query ?? "",
    scrollRevision: open?.scrollRevision ?? 0,
    truncated: open?.truncated ?? false,
  };
}

/** Returns focus to `targetRef` when Find is closed from its bar. */
export function useFocusAfterFind(targetRef: RefObject<HTMLElement | null>) {
  return useCallback(
    (reason: DocumentFindCloseReason) => {
      if (reason === "bar-escape" || reason === "bar-close") {
        targetRef.current?.focus();
      }
    },
    [targetRef],
  );
}
