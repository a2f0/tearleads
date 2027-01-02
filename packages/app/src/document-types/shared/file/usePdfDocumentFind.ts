import {
  type Dispatch,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
} from "react";
import type { DocumentFindBarModel } from "../find/DocumentFind";
import type { DocumentFindCloseReason } from "../find/DocumentFindBar";
import { useDocumentFindInitialQuery } from "../find/DocumentFindInitialQuery";
import type {
  DocumentFindEvent,
  DocumentFindOpenOptions,
  DocumentFindState,
} from "../find/documentFindMachine";
import { readElementSelectionText } from "../find/HighlightedTextContent";
import { useDocumentFindShortcut } from "../find/useDocumentFindShortcut";
import {
  useFocusAfterFind,
  useViewerFindState,
  viewerFindModel,
} from "../find/useDocumentFindState";
import {
  dispatchPdfFindCommand,
  type PdfFindEventBus,
  type PdfFindMatchesUpdate,
} from "./pdfFindBridge";

export interface PdfDocumentFindModel extends DocumentFindBarModel {
  readonly toggle: () => void;
}

function usePdfFindNavigationActions(params: {
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly eventBusRef: RefObject<PdfFindEventBus | null>;
  readonly stateRef: RefObject<DocumentFindState>;
}) {
  const { dispatch, eventBusRef, stateRef } = params;

  const setQuery = useCallback(
    (nextQuery: string) => {
      const bus = eventBusRef.current;
      const shouldSearch = nextQuery.length > 0 && bus !== null;
      dispatch({
        pending: shouldSearch,
        query: nextQuery,
        type: "query-changed",
      });
      if (!bus) {
        return;
      }
      if (nextQuery.length === 0) {
        dispatchPdfFindCommand(bus, { type: "close" });
        return;
      }
      dispatchPdfFindCommand(bus, {
        matchCase: stateRef.current.matchCase,
        query: nextQuery,
        type: "search",
      });
    },
    [dispatch, eventBusRef, stateRef],
  );

  const toggleMatchCase = useCallback(() => {
    const current = stateRef.current;
    const activeQuery =
      current.status === "open" ? current.query : current.lastQuery;
    const shouldSearch = activeQuery.length > 0 && eventBusRef.current !== null;
    dispatch({ pending: shouldSearch, type: "match-case-toggled" });
    if (shouldSearch && eventBusRef.current) {
      dispatchPdfFindCommand(eventBusRef.current, {
        matchCase: !current.matchCase,
        query: activeQuery,
        type: "casesensitivitychange",
      });
    }
  }, [dispatch, eventBusRef, stateRef]);

  const step = useCallback(
    (findPrevious: boolean) => {
      const current = stateRef.current;
      if (current.status !== "open" || current.query.length === 0) {
        return;
      }
      if (eventBusRef.current) {
        dispatchPdfFindCommand(eventBusRef.current, {
          findPrevious,
          matchCase: current.matchCase,
          query: current.query,
          type: "again",
        });
      }
      dispatch({
        type: findPrevious ? "previous-requested" : "next-requested",
      });
    },
    [dispatch, eventBusRef, stateRef],
  );

  const next = useCallback(() => step(false), [step]);
  const previous = useCallback(() => step(true), [step]);
  return { next, previous, setQuery, toggleMatchCase };
}

function usePdfFindActions(params: {
  readonly dispatch: Dispatch<DocumentFindEvent>;
  readonly eventBusRef: RefObject<PdfFindEventBus | null>;
  readonly onCloseRestoreFocus: (reason: DocumentFindCloseReason) => void;
  readonly stateRef: RefObject<DocumentFindState>;
}) {
  const { dispatch, eventBusRef, onCloseRestoreFocus, stateRef } = params;
  const navigation = usePdfFindNavigationActions({
    dispatch,
    eventBusRef,
    stateRef,
  });

  const open = useCallback(
    (initialQuery?: string, options?: DocumentFindOpenOptions) => {
      const current = stateRef.current;
      const nextQuery =
        initialQuery && initialQuery.length > 0
          ? initialQuery
          : current.status === "open"
            ? current.query
            : current.lastQuery;
      const shouldSearch = nextQuery.length > 0 && eventBusRef.current !== null;
      dispatch({
        focus: options?.focus,
        initialQuery,
        pending: shouldSearch,
        type: "opened",
      });
      if (shouldSearch && eventBusRef.current) {
        dispatchPdfFindCommand(eventBusRef.current, {
          matchCase: current.matchCase,
          query: nextQuery,
          type: "search",
        });
      }
    },
    [dispatch, eventBusRef, stateRef],
  );

  const close = useCallback(
    (reason: DocumentFindCloseReason = "bar-close") => {
      dispatch({ type: "closed" });
      if (eventBusRef.current) {
        dispatchPdfFindCommand(eventBusRef.current, { type: "close" });
      }
      onCloseRestoreFocus(reason);
    },
    [dispatch, eventBusRef, onCloseRestoreFocus],
  );

  const toggle = useCallback(() => {
    if (stateRef.current.status === "open") {
      close("toolbar-toggle");
    } else {
      open();
    }
  }, [close, open, stateRef]);

  return { ...navigation, close, open, toggle };
}

function useApplyInitialPdfFindQuery(params: {
  readonly eventBusRef: RefObject<PdfFindEventBus | null>;
  readonly findEnabled: boolean;
  readonly open: (
    initialQuery?: string,
    options?: DocumentFindOpenOptions,
  ) => void;
}): void {
  const { eventBusRef, findEnabled, open } = params;
  const initialFind = useDocumentFindInitialQuery();
  const appliedRequestIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (
      !findEnabled ||
      !initialFind?.request ||
      initialFind.request.query.length === 0 ||
      initialFind.request.requestId === appliedRequestIdRef.current ||
      eventBusRef.current === null
    ) {
      return;
    }
    appliedRequestIdRef.current = initialFind.request.requestId;
    open(initialFind.request.query);
    initialFind.consume(initialFind.request.requestId);
  }, [eventBusRef, findEnabled, initialFind, open]);
}

/**
 * Connects `documentFindMachine` and `useDocumentFindShortcut` to pdfjs-dist's
 * `PDFFindController` via the viewer's `EventBus`.
 */
export function usePdfDocumentFind(params: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly disabled: boolean;
  readonly documentKey: unknown;
  readonly eventBusRef: RefObject<PdfFindEventBus | null>;
  readonly pagesRef: RefObject<HTMLElement | null>;
  readonly viewportRef: RefObject<HTMLElement | null>;
}): {
  readonly find: PdfDocumentFindModel;
  readonly handleFindMatchesUpdate: (update: PdfFindMatchesUpdate) => void;
} {
  const { containerRef, disabled, documentKey, eventBusRef, viewportRef } =
    params;
  const {
    available: findEnabled,
    dispatch,
    state,
    stateRef,
  } = useViewerFindState({ documentKey, enabled: !disabled });
  const onCloseRestoreFocus = useFocusAfterFind(viewportRef);

  const actions = usePdfFindActions({
    dispatch,
    eventBusRef,
    onCloseRestoreFocus,
    stateRef,
  });
  useApplyInitialPdfFindQuery({
    eventBusRef,
    findEnabled,
    open: actions.open,
  });

  const handleFindMatchesUpdate = useCallback(
    (update: PdfFindMatchesUpdate) => {
      const current = stateRef.current;
      if (current.status !== "open" || current.query.length === 0) {
        return;
      }
      if (update.rawQuery !== null && update.rawQuery !== current.query) {
        return;
      }
      dispatch({
        activeIndex: update.activeIndex,
        matchCount: update.matchCount,
        pending: update.pending,
        type: "matches-synced",
      });
    },
    [dispatch, stateRef],
  );

  const getSelectedText = useCallback(
    () => readElementSelectionText(params.pagesRef.current),
    [params.pagesRef],
  );

  const find = viewerFindModel(state, findEnabled);
  useDocumentFindShortcut({
    containerRef,
    enabled: findEnabled,
    getSelectedText,
    isOpen: find.isOpen,
    onClose: actions.close,
    onNext: actions.next,
    onOpen: actions.open,
    onPrevious: actions.previous,
  });

  return {
    find: { ...actions, ...find },
    handleFindMatchesUpdate,
  };
}
