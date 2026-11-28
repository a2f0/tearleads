import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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

function focusResolvedElement(
  element: HTMLElement,
  fallbackKey: string | null,
  setChosenKey: (key: string) => void,
  setPendingFocus: (target: PendingFocusTarget | null) => void,
): void {
  const key = element.getAttribute("data-keyboard-item-key") ?? fallbackKey;
  if (key) setChosenKey(key);
  setPendingFocus(null);
  element.focus({ preventScroll: true });
}

interface PendingFocusResolutionParams<TItem> {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  frame: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  getLineIndex: (index: number) => number;
  items: ReadonlyArray<TItem>;
  offset: number;
  pendingFocus: PendingFocusTarget;
  resolveHostContainer: () => HTMLElement | null;
  rowHeight: number;
  setChosenKey: (key: string) => void;
  setPendingFocus: (target: PendingFocusTarget | null) => void;
  stickyHeaderSelector: string | undefined;
  totalCount: number;
}

function advancePendingCompositeFocus<TItem>(
  params: PendingFocusResolutionParams<TItem>,
): void {
  const { pendingFocus, setChosenKey, setPendingFocus } = params;
  const host = params.resolveHostContainer();
  const target = findPendingElement(host, pendingFocus.index, pendingFocus.key);
  if (target) {
    focusResolvedElement(
      target,
      pendingFocus.key,
      setChosenKey,
      setPendingFocus,
    );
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
    setPendingFocus(null);
    return;
  }
  const fallbackItem = params.items[fallback.index - params.offset];
  const fallbackKey =
    fallbackItem !== undefined ? params.getItemKey(fallbackItem) : null;
  const fallbackEl = findPendingElement(host, fallback.index, fallbackKey);
  if (fallbackEl) {
    focusResolvedElement(
      fallbackEl,
      fallbackKey,
      setChosenKey,
      setPendingFocus,
    );
    return;
  }
  scrollVirtualIndexIntoView({
    frame: params.frame,
    lineIndex: params.getLineIndex(fallback.index),
    rowHeight: params.rowHeight,
    stickyHeaderSelector: params.stickyHeaderSelector,
  });
  setPendingFocus({
    direction: fallback.direction,
    index: fallback.index,
    key: fallbackKey,
    reversed: fallback.reversed,
  });
}

function useCancelPendingFocusOnExternalFocus(
  pendingFocus: PendingFocusTarget | null,
  resolveHostContainer: () => HTMLElement | null,
  setPendingFocus: (target: PendingFocusTarget | null) => void,
): void {
  useEffect(() => {
    if (!pendingFocus) return;
    const host = resolveHostContainer();
    const doc = host?.ownerDocument ?? document;
    const handleFocusIn = (event: FocusEvent) => {
      if (
        host &&
        event.target instanceof Node &&
        !host.contains(event.target)
      ) {
        setPendingFocus(null);
      }
    };
    doc.addEventListener("focusin", handleFocusIn);
    return () => doc.removeEventListener("focusin", handleFocusIn);
  }, [pendingFocus, resolveHostContainer, setPendingFocus]);
}

function usePendingCompositeFocus<TItem>(
  params: Omit<PendingFocusResolutionParams<TItem>, "pendingFocus"> & {
    pendingFocus: PendingFocusTarget | null;
  },
): void {
  const {
    canFocusItem,
    frame,
    getItemKey,
    getLineIndex,
    items,
    offset,
    pendingFocus,
    resolveHostContainer,
    rowHeight,
    setChosenKey,
    setPendingFocus,
    stickyHeaderSelector,
    totalCount,
  } = params;
  useCancelPendingFocusOnExternalFocus(
    pendingFocus,
    resolveHostContainer,
    setPendingFocus,
  );
  useEffect(() => {
    if (!pendingFocus) return;
    advancePendingCompositeFocus({
      canFocusItem,
      frame,
      getItemKey,
      getLineIndex,
      items,
      offset,
      pendingFocus,
      resolveHostContainer,
      rowHeight,
      setChosenKey,
      setPendingFocus,
      stickyHeaderSelector,
      totalCount,
    });
  }, [
    canFocusItem,
    frame,
    getItemKey,
    getLineIndex,
    items,
    offset,
    pendingFocus,
    resolveHostContainer,
    rowHeight,
    setChosenKey,
    setPendingFocus,
    stickyHeaderSelector,
    totalCount,
  ]);
}

function useTrackedCompositeState(
  resetKey: unknown,
  defaultActiveKey: string | null,
) {
  const [chosenKey, setChosenKey] = useState<string | null>(null);
  const [pendingFocus, setPendingFocus] = useState<PendingFocusTarget | null>(
    null,
  );
  const [trackedResetKey, setTrackedResetKey] = useState(resetKey);
  const [trackedDefaultKey, setTrackedDefaultKey] = useState(defaultActiveKey);

  if (trackedResetKey !== resetKey) {
    setTrackedResetKey(resetKey);
    if (chosenKey !== null) setChosenKey(null);
    if (pendingFocus !== null) setPendingFocus(null);
  }
  if (trackedDefaultKey !== defaultActiveKey) {
    setTrackedDefaultKey(defaultActiveKey);
    if (chosenKey !== null) setChosenKey(null);
    if (pendingFocus !== null) setPendingFocus(null);
  }

  return { chosenKey, pendingFocus, setChosenKey, setPendingFocus };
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
  frame: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  getLineIndex: (index: number) => number;
  items: ReadonlyArray<TItem>;
  offset: number;
  resolveHostContainer: () => HTMLElement | null;
  rowHeight: number;
  setChosenKey: (key: string) => void;
  setPendingFocus: (target: PendingFocusTarget | null) => void;
  stickyHeaderSelector: string | undefined;
  totalCount: number;
}

function useCompositeFocusIndex<TItem>(params: FocusIndexOptions<TItem>) {
  const {
    frame,
    getItemKey,
    getLineIndex,
    items,
    offset,
    resolveHostContainer,
    rowHeight,
    setChosenKey,
    setPendingFocus,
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
      if (resolvedKey !== null) setChosenKey(resolvedKey);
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
        setPendingFocus(null);
        element.focus({ preventScroll: true });
      } else {
        setPendingFocus({ direction, index: clamped, key: resolvedKey });
      }
    },
    [
      frame,
      getItemKey,
      getLineIndex,
      items,
      offset,
      resolveHostContainer,
      rowHeight,
      setChosenKey,
      setPendingFocus,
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
  const { defaultActiveKey = null, frame, getItemKey, items, offset } = params;
  const containerRef = useRef<HTMLElement | null>(null);
  const { chosenKey, pendingFocus, setChosenKey, setPendingFocus } =
    useTrackedCompositeState(params.resetKey, defaultActiveKey);
  const setContainerNode = useCallback((node: HTMLElement | null) => {
    containerRef.current = node;
  }, []);
  const resolveHostContainer = useCallback(
    () => containerRef.current ?? frame ?? null,
    [frame],
  );

  usePendingCompositeFocus({
    ...params,
    pendingFocus,
    resolveHostContainer,
    setChosenKey,
    setPendingFocus,
  });

  const focusIndex = useCompositeFocusIndex({
    ...params,
    resolveHostContainer,
    setChosenKey,
    setPendingFocus,
  });

  const focusKey = useCallback(
    (key: string, globalIndex?: number) => {
      const localIdx = items.findIndex((item) => getItemKey(item) === key);
      if (localIdx >= 0) focusIndex(offset + localIdx, key);
      else if (globalIndex !== undefined) focusIndex(globalIndex, key);
    },
    [focusIndex, getItemKey, items, offset],
  );

  const handleItemFocus = useCallback(
    (key: string) => {
      setPendingFocus(null);
      setChosenKey(key);
    },
    [setChosenKey, setPendingFocus],
  );

  return {
    chosenKey,
    focusIndex,
    focusKey,
    handleItemFocus,
    setContainerNode,
  };
}
