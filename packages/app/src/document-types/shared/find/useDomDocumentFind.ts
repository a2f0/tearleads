import {
  type Dispatch,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import type { DocumentFindCloseReason } from "./DocumentFindBar";
import { useDocumentFindInitialQuery } from "./DocumentFindInitialQuery";
import { useDocumentFindSuppressed } from "./DocumentFindScope";
import {
  clampFindMatchIndex,
  type DocumentFindEvent,
  type DocumentFindState,
  INITIAL_DOCUMENT_FIND_STATE,
  transitionDocumentFind,
} from "./documentFindMachine";
import {
  applyDomFindHighlights,
  clearDomFindHighlights,
  type DomFindMatch,
  pickPreservedDomMatchIndex,
  scanDomTextMatches,
  scrollDomFindMatchIntoView,
} from "./domFindScanner";
import { readElementSelectionText } from "./HighlightedTextContent";
import { useDocumentFindShortcut } from "./useDocumentFindShortcut";
import { useDocumentFindToolbarAction } from "./useDocumentFindToolbarAction";

export interface DomDocumentFindModel {
  readonly activeIndex: number;
  readonly close: (reason?: DocumentFindCloseReason) => void;
  readonly focusRevision: number;
  readonly isOpen: boolean;
  readonly matchCase: boolean;
  readonly matchCount: number;
  readonly next: () => void;
  readonly open: (initialQuery?: string) => void;
  readonly previous: () => void;
  readonly query: string;
  readonly setQuery: (query: string) => void;
  readonly toggle: () => void;
  readonly toggleMatchCase: () => void;
  readonly truncated: boolean;
}

const DOM_FIND_MUTATION_OPTIONS: MutationObserverInit = {
  attributeFilter: [
    "aria-hidden",
    "class",
    "data-find-ignore",
    "hidden",
    "style",
  ],
  attributes: true,
  characterData: true,
  childList: true,
  subtree: true,
};

function useDomFindActions(params: {
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly onCloseRestoreFocus: (reason: DocumentFindCloseReason) => void;
  readonly stateRef: RefObject<DocumentFindState>;
}) {
  const { dispatch, onCloseRestoreFocus, stateRef } = params;

  const open = useCallback(
    (initialQuery?: string) => {
      dispatch({ initialQuery, type: "opened" });
    },
    [dispatch],
  );
  const close = useCallback(
    (reason: DocumentFindCloseReason = "bar-close") => {
      dispatch({ type: "closed" });
      onCloseRestoreFocus(reason);
    },
    [dispatch, onCloseRestoreFocus],
  );
  const toggle = useCallback(() => {
    if (stateRef.current.status === "open") {
      close("toolbar-toggle");
    } else {
      open();
    }
  }, [close, open, stateRef]);
  const setQuery = useCallback(
    (query: string) => dispatch({ query, type: "query-changed" }),
    [dispatch],
  );
  const toggleMatchCase = useCallback(
    () => dispatch({ type: "match-case-toggled" }),
    [dispatch],
  );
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

function isMutationOutsideFindBar(record: MutationRecord): boolean {
  const target = record.target;
  const element = target instanceof Element ? target : target.parentElement;
  return element === null || element.closest(".document-find-bar") === null;
}

function useDomFindMutationRevision(
  containerRef: RefObject<HTMLElement | null>,
  isOpen: boolean,
): number {
  const [domRevision, setDomRevision] = useState(0);

  useEffect(() => {
    if (!isOpen || typeof MutationObserver === "undefined") {
      return;
    }
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const observer = new MutationObserver((records) => {
      if (records.some(isMutationOutsideFindBar)) {
        setDomRevision((current) => current + 1);
      }
    });
    observer.observe(container, DOM_FIND_MUTATION_OPTIONS);
    return () => {
      observer.disconnect();
    };
  }, [containerRef, isOpen]);

  return domRevision;
}

interface DomFindScrollState {
  readonly hasScrolledMatch: boolean;
  readonly matchCase: boolean;
  readonly query: string;
  readonly scrollRevision: number;
}

const INITIAL_DOM_FIND_SCROLL_STATE: DomFindScrollState = {
  hasScrolledMatch: false,
  matchCase: false,
  query: "",
  scrollRevision: 0,
};

function runDomFindScanPass(params: {
  readonly activeIndex: number;
  readonly container: HTMLElement;
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly lastScrolledRef: RefObject<DomFindScrollState>;
  readonly matchCase: boolean;
  readonly matchesRef: RefObject<ReadonlyArray<DomFindMatch>>;
  readonly ownerId: symbol;
  readonly query: string;
  readonly scrollRevision: number;
  readonly stampedElements: Set<HTMLElement>;
}): void {
  const {
    activeIndex,
    container,
    dispatch,
    lastScrolledRef,
    matchCase,
    matchesRef,
    ownerId,
    query,
    scrollRevision,
    stampedElements,
  } = params;
  const previousMatches = matchesRef.current;
  const previousScroll = lastScrolledRef.current;
  const isDomOnlyRescan =
    previousScroll.query === query &&
    previousScroll.matchCase === matchCase &&
    previousScroll.scrollRevision === scrollRevision;

  const { matches, truncated } = scanDomTextMatches(container, query, {
    matchCase,
  });
  matchesRef.current = matches;
  const nextIndex = isDomOnlyRescan
    ? pickPreservedDomMatchIndex(previousMatches, activeIndex, matches)
    : clampFindMatchIndex(activeIndex, matches.length);

  applyDomFindHighlights({
    activeIndex: nextIndex,
    matches,
    ownerId,
    stampedElements,
  });
  dispatch({
    activeIndex: nextIndex,
    matchCount: matches.length,
    truncated,
    type: "matches-synced",
  });

  const scrollRequested = !isDomOnlyRescan || !previousScroll.hasScrolledMatch;
  if (nextIndex >= 0 && scrollRequested) {
    scrollDomFindMatchIntoView(matches[nextIndex]);
    lastScrolledRef.current = {
      hasScrolledMatch: true,
      matchCase,
      query,
      scrollRevision,
    };
  } else if (nextIndex < 0) {
    lastScrolledRef.current = {
      hasScrolledMatch: false,
      matchCase,
      query,
      scrollRevision,
    };
  }
}

function useApplyDomFindScan(params: {
  readonly activeIndex: number;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly domRevision: number;
  readonly isOpen: boolean;
  readonly matchCase: boolean;
  readonly matchesRef: RefObject<ReadonlyArray<DomFindMatch>>;
  readonly ownerId: symbol;
  readonly query: string;
  readonly scrollRevision: number;
  readonly stampedElementsRef: RefObject<Set<HTMLElement>>;
}): void {
  const {
    activeIndex,
    containerRef,
    dispatch,
    domRevision,
    isOpen,
    matchCase,
    matchesRef,
    ownerId,
    query,
    scrollRevision,
    stampedElementsRef,
  } = params;
  const lastScrolledRef = useRef<DomFindScrollState>(
    INITIAL_DOM_FIND_SCROLL_STATE,
  );

  useLayoutEffect(() => {
    void domRevision;
    const container = containerRef.current;
    if (!isOpen || !container) {
      matchesRef.current = [];
      lastScrolledRef.current = INITIAL_DOM_FIND_SCROLL_STATE;
      clearDomFindHighlights(ownerId, stampedElementsRef.current);
      return;
    }
    runDomFindScanPass({
      activeIndex,
      container,
      dispatch,
      lastScrolledRef,
      matchCase,
      matchesRef,
      ownerId,
      query,
      scrollRevision,
      stampedElements: stampedElementsRef.current,
    });
  }, [
    activeIndex,
    containerRef,
    dispatch,
    domRevision,
    isOpen,
    matchCase,
    matchesRef,
    ownerId,
    query,
    scrollRevision,
    stampedElementsRef,
  ]);

  useEffect(
    () => () => {
      clearDomFindHighlights(ownerId, stampedElementsRef.current);
    },
    [ownerId, stampedElementsRef],
  );
}

function useApplyInitialDomFindQuery(params: {
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly findActive: boolean;
}): void {
  const { dispatch, findActive } = params;
  const initialFind = useDocumentFindInitialQuery();
  const [appliedRequestId, setAppliedRequestId] = useState<number | null>(null);
  const pendingRequest =
    findActive &&
    initialFind?.request &&
    initialFind.request.query.length > 0 &&
    initialFind.request.requestId !== appliedRequestId
      ? initialFind.request
      : null;

  if (pendingRequest) {
    setAppliedRequestId(pendingRequest.requestId);
    dispatch({
      initialQuery: pendingRequest.query,
      type: "opened",
    });
  }

  useEffect(() => {
    if (
      initialFind?.request &&
      initialFind.request.requestId === appliedRequestId
    ) {
      initialFind.consume(appliedRequestId);
    }
  }, [appliedRequestId, initialFind]);
}

function useDomFindChrome(params: {
  readonly actions: ReturnType<typeof useDomFindActions>;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly findActive: boolean;
  readonly isOpen: boolean;
  readonly registerToolbarAction: boolean;
  readonly toolbarActionId: string;
}): void {
  const {
    actions,
    containerRef,
    findActive,
    isOpen,
    registerToolbarAction,
    toolbarActionId,
  } = params;
  const getSelectedText = useCallback(
    () => readElementSelectionText(containerRef.current),
    [containerRef],
  );

  useDocumentFindShortcut({
    containerRef,
    enabled: findActive,
    getSelectedText,
    isOpen,
    onClose: actions.close,
    onNext: actions.next,
    onOpen: actions.open,
    onPrevious: actions.previous,
  });
  useDocumentFindToolbarAction({
    enabled: registerToolbarAction && findActive,
    id: toolbarActionId,
    isOpen,
    onToggle: actions.toggle,
  });
}

/**
 * Non-mutating read-mode DOM Find controller for `StructuredDocument` views.
 * Highlights matches via `CSS.highlights` + `data-dom-find-*` fallback,
 * rescans on live DOM updates (including secret show/hide toggles), and never
 * touches form controls or masked secrets.
 */
export function useDomDocumentFind(params: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly documentKey?: unknown;
  readonly enabled?: boolean | undefined;
  readonly registerToolbarAction?: boolean | undefined;
  readonly toolbarActionId?: string | undefined;
}): DomDocumentFindModel {
  const {
    containerRef,
    documentKey,
    enabled = true,
    registerToolbarAction = true,
    toolbarActionId = "structured-document-find",
  } = params;
  const suppressed = useDocumentFindSuppressed();
  const findActive = enabled && !suppressed;
  const [state, dispatch] = useReducer(
    transitionDocumentFind,
    INITIAL_DOCUMENT_FIND_STATE,
  );
  const [trackedDocumentKey, setTrackedDocumentKey] = useState(documentKey);
  if (!Object.is(trackedDocumentKey, documentKey)) {
    setTrackedDocumentKey(documentKey);
    dispatch({ type: "document-switched" });
  }
  if (!findActive && state.status === "open") {
    dispatch({ type: "closed" });
  }
  useApplyInitialDomFindQuery({ dispatch, findActive });
  const stateRef = useRef(state);
  stateRef.current = state;
  const matchesRef = useRef<ReadonlyArray<DomFindMatch>>([]);
  const stampedElementsRef = useRef<Set<HTMLElement>>(new Set());
  const ownerIdRef = useRef<symbol>(Symbol("dom-find-owner"));

  const isOpen = findActive && state.status === "open";
  const query = isOpen ? state.query : "";
  const activeIndex = isOpen ? state.activeIndex : -1;
  const scrollRevision = isOpen ? state.scrollRevision : 0;
  const domRevision = useDomFindMutationRevision(containerRef, isOpen);

  useApplyDomFindScan({
    activeIndex,
    containerRef,
    dispatch,
    domRevision,
    isOpen,
    matchCase: state.matchCase,
    matchesRef,
    ownerId: ownerIdRef.current,
    query,
    scrollRevision,
    stampedElementsRef,
  });

  const onCloseRestoreFocus = useCallback(
    (reason: DocumentFindCloseReason) => {
      if (reason === "bar-escape" || reason === "bar-close") {
        containerRef.current?.focus();
      }
    },
    [containerRef],
  );
  const actions = useDomFindActions({
    dispatch,
    onCloseRestoreFocus,
    stateRef,
  });

  useDomFindChrome({
    actions,
    containerRef,
    findActive,
    isOpen,
    registerToolbarAction,
    toolbarActionId,
  });

  return {
    ...actions,
    activeIndex,
    focusRevision: isOpen ? state.focusRevision : 0,
    isOpen,
    matchCase: state.matchCase,
    matchCount: isOpen ? state.matchCount : 0,
    query,
    truncated: isOpen ? state.truncated : false,
  };
}
