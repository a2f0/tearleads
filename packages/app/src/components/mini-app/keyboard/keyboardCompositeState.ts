import {
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
import {
  createIdleCompositeFocusState,
  type KeyboardCompositeFocusEvent,
  transitionKeyboardCompositeFocus,
} from "./keyboardCompositeMachine";
import {
  findKeyboardItemByIndex,
  findKeyboardItemElement,
  type PendingFocusTarget,
  resolvePendingFocusFallback,
  scrollVirtualIndexIntoView,
} from "./keyboardNavigation";

export interface KeyboardRovingItemProps {
  "data-keyboard-item-index": number;
  "data-keyboard-item-key": string;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  tabIndex: number;
}

function findPendingElement(
  host: HTMLElement | null,
  index: number,
  key: string | null,
): HTMLElement | null {
  return (
    (key ? findKeyboardItemElement(host, key) : null) ??
    findKeyboardItemByIndex(host, index)
  );
}

function focusCompositeElement(
  element: HTMLElement,
  hasScrollFrame: boolean,
): void {
  if (hasScrollFrame) {
    element.focus({ preventScroll: true });
  } else {
    element.focus();
  }
}

function isCompositeItemFocusTarget(
  host: HTMLElement | null,
  target: EventTarget | null,
): boolean {
  if (!host || !(target instanceof Element) || !host.contains(target)) {
    return false;
  }
  const item = target.closest("[data-keyboard-item-key]");
  return item !== null && host.contains(item);
}

function finishPendingFocus(
  element: HTMLElement,
  fallbackKey: string | null,
  hasScrollFrame: boolean,
  dispatch: Dispatch<KeyboardCompositeFocusEvent>,
): void {
  const key = element.getAttribute("data-keyboard-item-key") ?? fallbackKey;
  if (key) {
    dispatch({ key, type: "focus-item" });
  } else {
    dispatch({ type: "cancel-pending" });
  }
  focusCompositeElement(element, hasScrollFrame);
}

interface PendingFocusResolutionParams<TItem> {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  dispatch: Dispatch<KeyboardCompositeFocusEvent>;
  frame: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  getLineIndex: (index: number) => number;
  items: ReadonlyArray<TItem>;
  offset: number;
  pendingFocus: PendingFocusTarget;
  resolveHostContainer: () => HTMLElement | null;
  rowHeight: number;
  stickyHeaderSelector: string | undefined;
  totalCount: number;
}

function advancePendingCompositeFocus<TItem>(
  params: PendingFocusResolutionParams<TItem>,
): void {
  const { dispatch, frame, pendingFocus } = params;
  const host = params.resolveHostContainer();
  const hasFrame = Boolean(frame);
  const target = findPendingElement(host, pendingFocus.index, pendingFocus.key);
  if (target) {
    finishPendingFocus(target, pendingFocus.key, hasFrame, dispatch);
    return;
  }
  const indexInWindow =
    pendingFocus.index >= params.offset &&
    pendingFocus.index < params.offset + params.items.length;
  if (!indexInWindow && pendingFocus.index < params.totalCount) {
    return;
  }
  const fallback = resolvePendingFocusFallback({
    canFocusItem: params.canFocusItem,
    host,
    items: params.items,
    offset: params.offset,
    pendingFocus,
    totalCount: params.totalCount,
  });
  if (!fallback || fallback.index === pendingFocus.index) {
    dispatch({ type: "cancel-pending" });
    return;
  }
  const fallbackItem = params.items[fallback.index - params.offset];
  const fallbackKey =
    fallbackItem !== undefined ? params.getItemKey(fallbackItem) : null;
  const fallbackEl = findPendingElement(host, fallback.index, fallbackKey);
  if (fallbackEl) {
    finishPendingFocus(fallbackEl, fallbackKey, hasFrame, dispatch);
    return;
  }
  scrollVirtualIndexIntoView({
    frame,
    lineIndex: params.getLineIndex(fallback.index),
    rowHeight: params.rowHeight,
    stickyHeaderSelector: params.stickyHeaderSelector,
  });
  dispatch({
    chosenKey: fallbackKey,
    pending: {
      direction: fallback.direction,
      index: fallback.index,
      key: fallbackKey,
      reversed: fallback.reversed,
    },
    type: "request-pending",
  });
}

function useCancelPendingFocusOnNonItemFocus(
  hasPendingFocus: boolean,
  resolveHostContainer: () => HTMLElement | null,
  dispatch: Dispatch<KeyboardCompositeFocusEvent>,
): void {
  useEffect(() => {
    if (!hasPendingFocus) return;
    const doc = resolveHostContainer()?.ownerDocument ?? document;
    const handleFocusIn = (event: FocusEvent) => {
      if (!isCompositeItemFocusTarget(resolveHostContainer(), event.target)) {
        dispatch({ type: "cancel-pending" });
      }
    };
    doc.addEventListener("focusin", handleFocusIn);
    return () => doc.removeEventListener("focusin", handleFocusIn);
  }, [dispatch, hasPendingFocus, resolveHostContainer]);
}

function usePendingCompositeFocus<TItem>(
  params: Omit<PendingFocusResolutionParams<TItem>, "pendingFocus"> & {
    pendingFocus: PendingFocusTarget | null;
  },
): void {
  const {
    canFocusItem,
    dispatch,
    frame,
    getItemKey,
    getLineIndex,
    items,
    offset,
    pendingFocus,
    resolveHostContainer,
    rowHeight,
    stickyHeaderSelector,
    totalCount,
  } = params;
  useCancelPendingFocusOnNonItemFocus(
    pendingFocus !== null,
    resolveHostContainer,
    dispatch,
  );
  useEffect(() => {
    if (!pendingFocus) return;
    advancePendingCompositeFocus({
      canFocusItem,
      dispatch,
      frame,
      getItemKey,
      getLineIndex,
      items,
      offset,
      pendingFocus,
      resolveHostContainer,
      rowHeight,
      stickyHeaderSelector,
      totalCount,
    });
  }, [
    canFocusItem,
    dispatch,
    frame,
    getItemKey,
    getLineIndex,
    items,
    offset,
    pendingFocus,
    resolveHostContainer,
    rowHeight,
    stickyHeaderSelector,
    totalCount,
  ]);
}

export function useCompositeContainerProps(primary: boolean) {
  return useMemo(
    () => ({
      "data-keyboard-composite": "true" as const,
      "data-keyboard-pane-primary": primary ? ("true" as const) : undefined,
    }),
    [primary],
  );
}

interface FocusIndexOptions<TItem> {
  dispatch: Dispatch<KeyboardCompositeFocusEvent>;
  frame: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  getLineIndex: (index: number) => number;
  items: ReadonlyArray<TItem>;
  offset: number;
  resolveHostContainer: () => HTMLElement | null;
  rowHeight: number;
  stickyHeaderSelector: string | undefined;
  totalCount: number;
}

function useCompositeFocusIndex<TItem>(params: FocusIndexOptions<TItem>) {
  const {
    dispatch,
    frame,
    getItemKey,
    getLineIndex,
    items,
    offset,
    resolveHostContainer,
    rowHeight,
    stickyHeaderSelector,
    totalCount,
  } = params;
  return useCallback(
    (targetIndex: number, targetKey?: string | null, direction: -1 | 1 = 1) => {
      if (totalCount <= 0) return;
      const clamped = Math.min(totalCount - 1, Math.max(0, targetIndex));
      const localItem = items[clamped - offset];
      const resolvedKey =
        targetKey ?? (localItem !== undefined ? getItemKey(localItem) : null);
      scrollVirtualIndexIntoView({
        frame,
        lineIndex: getLineIndex(clamped),
        rowHeight,
        stickyHeaderSelector,
      });
      const element = findPendingElement(
        resolveHostContainer(),
        clamped,
        resolvedKey,
      );
      if (element) {
        finishPendingFocus(element, resolvedKey, Boolean(frame), dispatch);
      } else {
        dispatch({
          chosenKey: resolvedKey,
          pending: { direction, index: clamped, key: resolvedKey },
          type: "request-pending",
        });
      }
    },
    [
      dispatch,
      frame,
      getItemKey,
      getLineIndex,
      items,
      offset,
      resolveHostContainer,
      rowHeight,
      stickyHeaderSelector,
      totalCount,
    ],
  );
}

export function useKeyboardCompositeController<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  defaultActiveKey?: string | null | undefined;
  frame: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  getLineIndex: (index: number) => number;
  items: ReadonlyArray<TItem>;
  offset: number;
  resetKey: unknown;
  rowHeight: number;
  stickyHeaderSelector: string | undefined;
  totalCount: number;
}) {
  const {
    defaultActiveKey = null,
    frame,
    getItemKey,
    items,
    offset,
    resetKey,
  } = params;
  const containerRef = useRef<HTMLElement | null>(null);
  const [state, dispatch] = useReducer(
    transitionKeyboardCompositeFocus,
    { defaultActiveKey, resetKey },
    ({ defaultActiveKey: initialDefault, resetKey: initialReset }) =>
      createIdleCompositeFocusState(initialReset, initialDefault),
  );
  const contextChanged =
    !Object.is(state.resetKey, resetKey) ||
    state.defaultActiveKey !== defaultActiveKey;
  const effectiveState = contextChanged
    ? createIdleCompositeFocusState(resetKey, defaultActiveKey)
    : state;

  useEffect(() => {
    if (contextChanged) {
      dispatch({ defaultActiveKey, resetKey, type: "sync-context" });
    }
  }, [contextChanged, defaultActiveKey, resetKey]);

  const setContainerNode = useCallback((node: HTMLElement | null) => {
    containerRef.current = node;
  }, []);
  const resolveHostContainer = useCallback(
    () => containerRef.current ?? frame ?? null,
    [frame],
  );

  usePendingCompositeFocus({
    ...params,
    dispatch,
    pendingFocus:
      effectiveState.status === "pending" ? effectiveState.pending : null,
    resolveHostContainer,
  });

  const focusIndex = useCompositeFocusIndex({
    ...params,
    dispatch,
    resolveHostContainer,
  });

  const focusKey = useCallback(
    (key: string, globalIndex?: number) => {
      const localIdx = items.findIndex((item) => getItemKey(item) === key);
      if (localIdx >= 0) focusIndex(offset + localIdx, key);
      else if (globalIndex !== undefined) focusIndex(globalIndex, key);
    },
    [focusIndex, getItemKey, items, offset],
  );

  const handleItemFocus = useCallback((key: string) => {
    dispatch({ key, type: "focus-item" });
  }, []);

  return {
    chosenKey: effectiveState.chosenKey,
    focusIndex,
    focusKey,
    getContainerNode: resolveHostContainer,
    handleItemFocus,
    setContainerNode,
  };
}
