import { triggerKeyboardContextMenu } from "@tearleads/windowing";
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
  getNextGridIndex,
  getPageStepCount,
  isContextMenuShortcut,
  isPlainActivationKey,
  scrollVirtualIndexIntoView,
} from "./keyboardNavigation";
import type { KeyboardRovingItemProps } from "./useKeyboardListNavigation";

export interface KeyboardGridNavigationOptions<TItem> {
  canFocusItem?: ((item: TItem) => boolean) | undefined;
  columns: number;
  frame?: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  items: ReadonlyArray<TItem>;
  offset?: number | undefined;
  primary?: boolean | undefined;
  resetKey?: unknown;
  rowHeight?: number | undefined;
  stickyHeaderSelector?: string | undefined;
  totalCount?: number | undefined;
}

export interface KeyboardGridItemBindingParams {
  index: number;
  key: string;
  onActivate?: (() => void) | undefined;
  onContextMenu?: (() => void) | undefined;
}

interface PendingGridFocus {
  index: number;
  key: string | null;
}

function getGridDirection(key: string): -1 | 1 {
  return key === "ArrowLeft" ||
    key === "ArrowUp" ||
    key === "PageUp" ||
    key === "End"
    ? -1
    : 1;
}

function findNextFocusableGridIndex<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  direction: -1 | 1;
  items: ReadonlyArray<TItem>;
  offset: number;
  startIndex: number;
  totalCount: number;
}): number | null {
  const { canFocusItem, direction, items, offset, startIndex, totalCount } =
    params;
  if (totalCount <= 0) {
    return null;
  }
  const clampedStart = Math.min(totalCount - 1, Math.max(0, startIndex));
  if (!canFocusItem) {
    return clampedStart;
  }
  for (
    let candidate = clampedStart;
    candidate >= 0 && candidate < totalCount;
    candidate += direction
  ) {
    const item = items[candidate - offset];
    if (item === undefined || canFocusItem(item)) {
      return candidate;
    }
  }
  return null;
}

function resolveGridActiveKey<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  chosenKey: string | null;
  getItemKey: (item: TItem) => string;
  items: ReadonlyArray<TItem>;
}): string | null {
  let firstFocusable: string | null = null;
  const renderedKeys = new Set<string>();
  for (const item of params.items) {
    if (!params.canFocusItem || params.canFocusItem(item)) {
      const key = params.getItemKey(item);
      if (firstFocusable === null) {
        firstFocusable = key;
      }
      renderedKeys.add(key);
    }
  }
  return params.chosenKey !== null && renderedKeys.has(params.chosenKey)
    ? params.chosenKey
    : firstFocusable;
}

function handleGridItemKeyDown<TItem>(params: {
  binding: KeyboardGridItemBindingParams;
  canFocusItem: ((item: TItem) => boolean) | undefined;
  columns: number;
  event: ReactKeyboardEvent<HTMLElement>;
  focusIndex: (targetIndex: number) => void;
  frame: HTMLElement | null | undefined;
  items: ReadonlyArray<TItem>;
  offset: number;
  rowHeight: number;
  stickyHeaderSelector: string | undefined;
  totalCount: number;
}): void {
  const { binding, event } = params;
  if (event.defaultPrevented) {
    return;
  }
  if (isContextMenuShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    if (binding.onContextMenu) {
      binding.onContextMenu();
    } else {
      triggerKeyboardContextMenu(event.currentTarget);
    }
    return;
  }
  if (isPlainActivationKey(event)) {
    if (binding.onActivate) {
      event.preventDefault();
      event.stopPropagation();
      binding.onActivate();
    }
    return;
  }
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return;
  }
  const rawNext = getNextGridIndex({
    columns: params.columns,
    currentIndex: binding.index,
    key: event.key,
    pageSize: getPageStepCount({
      frame: params.frame,
      rowHeight: params.rowHeight,
      stickyHeaderSelector: params.stickyHeaderSelector,
    }),
    totalCount: params.totalCount,
  });
  if (rawNext === null) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const resolved = findNextFocusableGridIndex({
    canFocusItem: params.canFocusItem,
    direction: getGridDirection(event.key),
    items: params.items,
    offset: params.offset,
    startIndex: rawNext,
    totalCount: params.totalCount,
  });
  if (resolved !== null) {
    params.focusIndex(resolved);
  }
}

function usePendingGridFocus(params: {
  items: ReadonlyArray<unknown>;
  offset: number;
  pendingFocus: PendingGridFocus | null;
  resolveHostContainer: () => HTMLElement | null;
  setChosenKey: (key: string) => void;
  setPendingFocus: (target: PendingGridFocus | null) => void;
}): void {
  const {
    items,
    offset,
    pendingFocus,
    resolveHostContainer,
    setChosenKey,
    setPendingFocus,
  } = params;

  useEffect(() => {
    if (!pendingFocus) {
      return;
    }
    const host = resolveHostContainer();
    const target =
      (pendingFocus.key
        ? findKeyboardItemElement(host, pendingFocus.key)
        : null) ?? findKeyboardItemByIndex(host, pendingFocus.index);
    if (!target) {
      return;
    }
    const targetKey = target.getAttribute("data-keyboard-item-key");
    if (targetKey) {
      setChosenKey(targetKey);
    }
    setPendingFocus(null);
    target.focus({ preventScroll: true });
  }, [
    items,
    offset,
    pendingFocus,
    resolveHostContainer,
    setChosenKey,
    setPendingFocus,
  ]);
}

function useGridFocusController<TItem>(params: {
  frame: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  items: ReadonlyArray<TItem>;
  offset: number;
  resetKey: unknown;
  rowHeight: number;
  safeColumns: number;
  stickyHeaderSelector: string | undefined;
  totalCount: number;
}) {
  const {
    frame,
    getItemKey,
    items,
    offset,
    resetKey,
    rowHeight,
    safeColumns,
    stickyHeaderSelector,
    totalCount,
  } = params;
  const containerRef = useRef<HTMLElement | null>(null);
  const [chosenKey, setChosenKey] = useState<string | null>(null);
  const [pendingFocus, setPendingFocus] = useState<PendingGridFocus | null>(
    null,
  );
  const [trackedResetKey, setTrackedResetKey] = useState(resetKey);

  if (trackedResetKey !== resetKey) {
    setTrackedResetKey(resetKey);
    if (chosenKey !== null) setChosenKey(null);
    if (pendingFocus !== null) setPendingFocus(null);
  }

  const setContainerNode = useCallback((node: HTMLElement | null) => {
    containerRef.current = node;
  }, []);
  const resolveHostContainer = useCallback(
    () => containerRef.current ?? frame ?? null,
    [frame],
  );

  usePendingGridFocus({
    items,
    offset,
    pendingFocus,
    resolveHostContainer,
    setChosenKey,
    setPendingFocus,
  });

  const focusIndex = useCallback(
    (targetIndex: number, targetKey?: string | null) => {
      if (totalCount <= 0) return;
      const clamped = Math.min(totalCount - 1, Math.max(0, targetIndex));
      const localItem = items[clamped - offset];
      const resolvedKey =
        targetKey ?? (localItem !== undefined ? getItemKey(localItem) : null);
      if (resolvedKey !== null) setChosenKey(resolvedKey);
      scrollVirtualIndexIntoView({
        frame,
        lineIndex: Math.floor(clamped / safeColumns),
        rowHeight,
        stickyHeaderSelector,
      });
      const host = resolveHostContainer();
      const element =
        (resolvedKey ? findKeyboardItemElement(host, resolvedKey) : null) ??
        findKeyboardItemByIndex(host, clamped);
      if (element) {
        setPendingFocus(null);
        element.focus({ preventScroll: true });
      } else {
        setPendingFocus({ index: clamped, key: resolvedKey });
      }
    },
    [
      frame,
      getItemKey,
      items,
      offset,
      resolveHostContainer,
      rowHeight,
      safeColumns,
      stickyHeaderSelector,
      totalCount,
    ],
  );

  return { chosenKey, focusIndex, setChosenKey, setContainerNode };
}

/**
 * Shared 2D roving-tabindex keyboard navigation for tile grids (Explorer item
 * grid, Blob grid, Search grid, New Structured Document picker).
 */
export function useKeyboardGridNavigation<TItem>(
  options: KeyboardGridNavigationOptions<TItem>,
) {
  const {
    canFocusItem,
    columns,
    frame,
    getItemKey,
    items,
    offset = 0,
    primary = false,
    resetKey,
    rowHeight = 136,
    stickyHeaderSelector = ".mini-app-item-grid-header",
  } = options;
  const safeColumns = Math.max(1, columns);
  const totalCount = options.totalCount ?? items.length;
  const { chosenKey, focusIndex, setChosenKey, setContainerNode } =
    useGridFocusController({
      frame,
      getItemKey,
      items,
      offset,
      resetKey,
      rowHeight,
      safeColumns,
      stickyHeaderSelector,
      totalCount,
    });

  const activeKey = useMemo(
    () => resolveGridActiveKey({ canFocusItem, chosenKey, getItemKey, items }),
    [canFocusItem, chosenKey, getItemKey, items],
  );

  const getItemProps = useCallback(
    (binding: KeyboardGridItemBindingParams): KeyboardRovingItemProps => ({
      "data-keyboard-item-index": binding.index,
      "data-keyboard-item-key": binding.key,
      onFocus: () => setChosenKey(binding.key),
      onKeyDown: (event) =>
        handleGridItemKeyDown({
          binding,
          canFocusItem,
          columns: safeColumns,
          event,
          focusIndex,
          frame,
          items,
          offset,
          rowHeight,
          stickyHeaderSelector,
          totalCount,
        }),
      tabIndex: activeKey === binding.key ? 0 : -1,
    }),
    [
      activeKey,
      canFocusItem,
      focusIndex,
      frame,
      items,
      offset,
      rowHeight,
      safeColumns,
      setChosenKey,
      stickyHeaderSelector,
      totalCount,
    ],
  );

  const containerProps = useMemo(
    () => ({
      "data-keyboard-composite": "true" as const,
      "data-keyboard-pane-primary": primary ? ("true" as const) : undefined,
    }),
    [primary],
  );

  return {
    activeKey,
    containerProps,
    focusIndex,
    getItemProps,
    setContainerNode,
  };
}
