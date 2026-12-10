import {
  type Dispatch,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
import {
  clampFindMatchIndex,
  type DocumentFindEvent,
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
  readonly close: () => void;
  readonly focusRevision: number;
  readonly isOpen: boolean;
  readonly matchCase: boolean;
  readonly matchCount: number;
  readonly matches: ReadonlyArray<TextMatchRange>;
  readonly next: () => void;
  readonly open: (initialQuery?: string) => void;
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

  useEffect(() => {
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

function useTextFindActions(params: {
  readonly activeMatchRef: RefObject<TextMatchRange | null>;
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly onCloseRef: RefObject<
    ((activeMatch: TextMatchRange | null) => void) | undefined
  >;
  readonly stateRef: RefObject<DocumentFindState>;
  readonly textRef: RefObject<string>;
}) {
  const { activeMatchRef, dispatch, onCloseRef, stateRef, textRef } = params;

  const open = useCallback(
    (initialQuery?: string) => {
      const current = stateRef.current;
      const nextQuery =
        initialQuery && initialQuery.length > 0
          ? initialQuery
          : current.status === "open"
            ? current.query
            : current.lastQuery;
      const computed = findTextMatches(textRef.current, nextQuery, {
        matchCase: current.matchCase,
      });
      const keepIndex =
        current.status === "open" && nextQuery === current.query
          ? clampFindMatchIndex(current.activeIndex, computed.matches.length)
          : undefined;
      dispatch({
        activeIndex: keepIndex,
        initialQuery,
        matchCount: computed.matches.length,
        truncated: computed.truncated,
        type: "opened",
      });
    },
    [dispatch, stateRef, textRef],
  );

  const close = useCallback(() => {
    const closingMatch = activeMatchRef.current;
    dispatch({ type: "closed" });
    onCloseRef.current?.(closingMatch);
  }, [activeMatchRef, dispatch, onCloseRef]);

  const toggle = useCallback(() => {
    if (stateRef.current.status === "open") {
      close();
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
    () => dispatch({ type: "next-requested" }),
    [dispatch],
  );
  const previous = useCallback(
    () => dispatch({ type: "previous-requested" }),
    [dispatch],
  );

  return { close, next, open, previous, setQuery, toggle, toggleMatchCase };
}

interface UseTextDocumentFindParams {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly disabled?: boolean | undefined;
  readonly documentKey?: unknown;
  readonly getSelectedText?: (() => string | null) | undefined;
  readonly onClose?: ((activeMatch: TextMatchRange | null) => void) | undefined;
  readonly registerToolbarAction?: boolean | undefined;
  readonly text: string;
  readonly toolbarActionId?: string | undefined;
}

function useResetFindOnDocumentSwitch(
  documentKey: unknown,
  dispatch: Dispatch<DocumentFindEvent>,
): void {
  const documentKeyRef = useRef(documentKey);
  useEffect(() => {
    if (Object.is(documentKeyRef.current, documentKey)) {
      return;
    }
    documentKeyRef.current = documentKey;
    dispatch({ type: "document-switched" });
  }, [dispatch, documentKey]);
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
  const {
    containerRef,
    disabled = false,
    documentKey,
    getSelectedText,
    onClose,
    registerToolbarAction = true,
    text,
    toolbarActionId,
  } = params;
  const [state, dispatch] = useReducer(
    transitionDocumentFind,
    INITIAL_DOCUMENT_FIND_STATE,
  );
  const stateRef = useRef(state);
  stateRef.current = state;
  const textRef = useRef(text);
  textRef.current = text;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isOpen = state.status === "open";
  const query = isOpen ? state.query : "";
  const { matchCase } = state;

  const { matches, truncated } = useMemo(
    () =>
      isOpen
        ? findTextMatches(text, query, { matchCase })
        : EMPTY_TEXT_MATCH_RESULT,
    [isOpen, matchCase, query, text],
  );
  const activeIndex = isOpen
    ? clampFindMatchIndex(state.activeIndex, matches.length)
    : -1;
  const activeMatch = activeIndex >= 0 ? (matches[activeIndex] ?? null) : null;
  const activeMatchRef = useRef<TextMatchRange | null>(activeMatch);
  activeMatchRef.current = activeMatch;

  usePreserveTextFindOnExternalEdit({
    activeIndex,
    dispatch,
    isOpen,
    matchCase,
    matches,
    query,
    text,
    truncated,
  });
  useResetFindOnDocumentSwitch(documentKey, dispatch);

  const actions = useTextFindActions({
    activeMatchRef,
    dispatch,
    onCloseRef,
    stateRef,
    textRef,
  });
  useTextFindHostBindings({
    actions,
    containerRef,
    disabled,
    getSelectedText,
    isOpen,
    registerToolbarAction,
    toolbarActionId,
  });

  return {
    ...actions,
    activeIndex,
    activeMatch,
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
