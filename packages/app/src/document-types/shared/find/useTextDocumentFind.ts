import {
  type Dispatch,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import type { DocumentFindCloseReason } from "./DocumentFindBar";
import { usePendingInitialFindQuery } from "./DocumentFindInitialQuery";
import { useDocumentFindSuppressed } from "./DocumentFindScope";
import {
  clampFindMatchIndex,
  type DocumentFindEvent,
  type DocumentFindOpenOptions,
  type DocumentFindState,
  INITIAL_DOCUMENT_FIND_STATE,
  transitionDocumentFind,
} from "./documentFindMachine";
import {
  EMPTY_TEXT_MATCH_RESULT,
  findTextMatches,
  pickPreservedMatchIndex,
  type TextMatchRange,
} from "./textMatchRanges";
import { useDocumentFindShortcut } from "./useDocumentFindShortcut";
import { useDocumentFindToolbarAction } from "./useDocumentFindToolbarAction";

export interface TextDocumentFindModel {
  readonly activeIndex: number;
  readonly activeMatch: TextMatchRange | null;
  readonly available: boolean;
  readonly close: (reason?: DocumentFindCloseReason) => void;
  readonly focusRevision: number;
  readonly isOpen: boolean;
  readonly matchCase: boolean;
  readonly matchCount: number;
  readonly matches: ReadonlyArray<TextMatchRange>;
  readonly next: () => void;
  readonly open: (
    initialQuery?: string,
    options?: DocumentFindOpenOptions,
  ) => void;
  readonly previous: () => void;
  readonly query: string;
  readonly scrollRevision: number;
  readonly setQuery: (query: string) => void;
  readonly toggle: () => void;
  readonly toggleMatchCase: () => void;
  readonly truncated: boolean;
}

// Keep the user's approximate position when `text` changes under an already-
// open Find bar with the same query and case mode (local typing or CRDT merge).
function usePreserveTextFindOnExternalEdit(params: {
  readonly activeIndex: number;
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly isOpen: boolean;
  readonly matchCase: boolean;
  readonly matches: ReadonlyArray<TextMatchRange>;
  readonly query: string;
  readonly text: string;
  readonly truncated: boolean;
}): void {
  const {
    activeIndex,
    dispatch,
    isOpen,
    matchCase,
    matches,
    query,
    text,
    truncated,
  } = params;
  const previousRef = useRef({
    activeIndex,
    isOpen,
    matchCase,
    matches,
    query,
    text,
  });

  // Sync before paint so live edits and remote CRDT merges never flash a stale
  // active match index for a frame.
  useLayoutEffect(() => {
    const previous = previousRef.current;
    if (
      previous.isOpen &&
      isOpen &&
      previous.query === query &&
      previous.matchCase === matchCase &&
      previous.text !== text
    ) {
      dispatch({
        activeIndex: pickPreservedMatchIndex(
          previous.matches,
          previous.activeIndex,
          matches,
        ),
        matchCount: matches.length,
        scroll:
          previous.text.length === 0 &&
          previous.matches.length === 0 &&
          matches.length > 0,
        truncated,
        type: "matches-synced",
      });
    }
    previousRef.current = {
      activeIndex,
      isOpen,
      matchCase,
      matches,
      query,
      text,
    };
  }, [
    activeIndex,
    dispatch,
    isOpen,
    matchCase,
    matches,
    query,
    text,
    truncated,
  ]);
}

// The `opened` event for text: the query it opens on, with its matches counted
// and the active match kept when the query does not change.
function textFindOpenedEvent(
  current: DocumentFindState,
  text: string,
  initialQuery: string | undefined,
  options: DocumentFindOpenOptions | undefined,
): DocumentFindEvent {
  const nextQuery =
    initialQuery && initialQuery.length > 0
      ? initialQuery
      : current.status === "open"
        ? current.query
        : current.lastQuery;
  const computed = findTextMatches(text, nextQuery, {
    matchCase: current.matchCase,
  });
  const keepIndex =
    current.status === "open" && nextQuery === current.query
      ? clampFindMatchIndex(current.activeIndex, computed.matches.length)
      : undefined;
  return {
    activeIndex: keepIndex,
    focus: options?.focus,
    initialQuery,
    matchCount: computed.matches.length,
    truncated: computed.truncated,
    type: "opened",
  };
}

function useTextFindActions(params: {
  readonly activeMatchRef: RefObject<TextMatchRange | null>;
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly matchCountRef: RefObject<number>;
  readonly onCloseRef: RefObject<
    | ((
        activeMatch: TextMatchRange | null,
        reason: DocumentFindCloseReason,
      ) => void)
    | undefined
  >;
  readonly stateRef: RefObject<DocumentFindState>;
  readonly textRef: RefObject<string>;
}) {
  const {
    activeMatchRef,
    dispatch,
    matchCountRef,
    onCloseRef,
    stateRef,
    textRef,
  } = params;

  const open = useCallback(
    (initialQuery?: string, options?: DocumentFindOpenOptions) => {
      dispatch(
        textFindOpenedEvent(
          stateRef.current,
          textRef.current,
          initialQuery,
          options,
        ),
      );
    },
    [dispatch, stateRef, textRef],
  );

  const close = useCallback(
    (reason: DocumentFindCloseReason = "bar-close") => {
      const closingMatch = activeMatchRef.current;
      dispatch({ type: "closed" });
      onCloseRef.current?.(closingMatch, reason);
    },
    [activeMatchRef, dispatch, onCloseRef],
  );

  const toggle = useCallback(() => {
    if (stateRef.current.status === "open") {
      close("toolbar-toggle");
    } else {
      open();
    }
  }, [close, open, stateRef]);

  const setQuery = useCallback(
    (nextQuery: string) => {
      const computed = findTextMatches(textRef.current, nextQuery, {
        matchCase: stateRef.current.matchCase,
      });
      dispatch({
        matchCount: computed.matches.length,
        query: nextQuery,
        truncated: computed.truncated,
        type: "query-changed",
      });
    },
    [dispatch, stateRef, textRef],
  );

  const toggleMatchCase = useCallback(() => {
    const current = stateRef.current;
    const activeQuery =
      current.status === "open" ? current.query : current.lastQuery;
    const computed = findTextMatches(textRef.current, activeQuery, {
      matchCase: !current.matchCase,
    });
    dispatch({
      matchCount: computed.matches.length,
      truncated: computed.truncated,
      type: "match-case-toggled",
    });
  }, [dispatch, stateRef, textRef]);

  const next = useCallback(
    () =>
      dispatch({ matchCount: matchCountRef.current, type: "next-requested" }),
    [dispatch, matchCountRef],
  );
  const previous = useCallback(
    () =>
      dispatch({
        matchCount: matchCountRef.current,
        type: "previous-requested",
      }),
    [dispatch, matchCountRef],
  );

  return { close, next, open, previous, setQuery, toggle, toggleMatchCase };
}

interface UseTextDocumentFindParams {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly disabled?: boolean | undefined;
  readonly documentKey?: unknown;
  readonly enabled?: boolean | undefined;
  readonly getSelectedText?: (() => string | null) | undefined;
  readonly onClose?:
    | ((
        activeMatch: TextMatchRange | null,
        reason: DocumentFindCloseReason,
      ) => void)
    | undefined;
  readonly registerToolbarAction?: boolean | undefined;
  readonly text: string;
  readonly toolbarActionId?: string | undefined;
}

// Adjust state during render so a switched note drops Find in the same commit
// without flashing the Find bar or suppressing the new note's auto-focus.
function useResetFindOnDocumentSwitch(
  documentKey: unknown,
  dispatch: Dispatch<DocumentFindEvent>,
): void {
  const [trackedDocumentKey, setTrackedDocumentKey] = useState(documentKey);
  if (!Object.is(trackedDocumentKey, documentKey)) {
    setTrackedDocumentKey(documentKey);
    dispatch({ type: "document-switched" });
  }
}

function useApplyInitialTextFindQuery(params: {
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly findActive: boolean;
  readonly matchCase: boolean;
  readonly text: string;
}): void {
  const { dispatch, findActive, matchCase, text } = params;
  const pendingQuery = usePendingInitialFindQuery(findActive);
  if (pendingQuery !== null) {
    const computed = findTextMatches(text, pendingQuery, { matchCase });
    dispatch({
      initialQuery: pendingQuery,
      matchCount: computed.matches.length,
      truncated: computed.truncated,
      type: "opened",
    });
  }
}

function useTextFindHostBindings(params: {
  readonly actions: ReturnType<typeof useTextFindActions>;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly disabled: boolean;
  readonly getSelectedText?: (() => string | null) | undefined;
  readonly isOpen: boolean;
  readonly registerToolbarAction: boolean;
  readonly toolbarActionId?: string | undefined;
}): void {
  const {
    actions,
    containerRef,
    disabled,
    getSelectedText,
    isOpen,
    registerToolbarAction,
    toolbarActionId,
  } = params;
  useDocumentFindShortcut({
    containerRef,
    enabled: !disabled,
    getSelectedText,
    isOpen,
    onClose: actions.close,
    onNext: actions.next,
    onOpen: actions.open,
    onPrevious: actions.previous,
  });
  useDocumentFindToolbarAction({
    disabled,
    enabled: registerToolbarAction,
    id: toolbarActionId,
    isOpen,
    onToggle: actions.toggle,
  });
}

/**
 * Complete in-document find controller for plain-text documents (Notes, JSON
 * files, serialized views). Combines the explicit find state machine, Unicode-
 * safe substring scanning, Cmd/Ctrl+F shortcut handling, and the pane toolbar
 * toggle button.
 */
export function useTextDocumentFind(
  params: UseTextDocumentFindParams,
): TextDocumentFindModel {
  const suppressed = useDocumentFindSuppressed();
  const findActive = (params.enabled ?? true) && !suppressed;
  const [state, dispatch] = useReducer(
    transitionDocumentFind,
    INITIAL_DOCUMENT_FIND_STATE,
  );
  const stateRef = useRef(state);
  stateRef.current = state;
  const textRef = useRef(params.text);
  textRef.current = params.text;
  const onCloseRef = useRef(params.onClose);
  onCloseRef.current = params.onClose;

  const isOpen = findActive && state.status === "open";
  const query = isOpen ? state.query : "";
  const { matchCase } = state;

  const { matches, truncated } = useMemo(
    () =>
      isOpen
        ? findTextMatches(params.text, query, { matchCase })
        : EMPTY_TEXT_MATCH_RESULT,
    [isOpen, matchCase, params.text, query],
  );
  const activeIndex = isOpen
    ? clampFindMatchIndex(state.activeIndex, matches.length)
    : -1;
  const activeMatch = activeIndex >= 0 ? (matches[activeIndex] ?? null) : null;
  const activeMatchRef = useRef<TextMatchRange | null>(activeMatch);
  activeMatchRef.current = activeMatch;
  const matchCountRef = useRef(matches.length);
  matchCountRef.current = matches.length;

  usePreserveTextFindOnExternalEdit({
    activeIndex,
    dispatch,
    isOpen,
    matchCase,
    matches,
    query,
    text: params.text,
    truncated,
  });
  useResetFindOnDocumentSwitch(params.documentKey, dispatch);
  useApplyInitialTextFindQuery({
    dispatch,
    findActive,
    matchCase,
    text: params.text,
  });

  const actions = useTextFindActions({
    activeMatchRef,
    dispatch,
    matchCountRef,
    onCloseRef,
    stateRef,
    textRef,
  });
  const disabled = (params.disabled ?? false) || !findActive;
  useTextFindHostBindings({
    actions,
    containerRef: params.containerRef,
    disabled,
    getSelectedText: params.getSelectedText,
    isOpen,
    registerToolbarAction: (params.registerToolbarAction ?? true) && findActive,
    toolbarActionId: params.toolbarActionId,
  });

  return {
    ...actions,
    activeIndex,
    activeMatch,
    available: !disabled,
    focusRevision: isOpen ? state.focusRevision : 0,
    isOpen,
    matchCase,
    matchCount: matches.length,
    matches,
    query,
    scrollRevision: isOpen ? state.scrollRevision : 0,
    truncated,
  };
}
