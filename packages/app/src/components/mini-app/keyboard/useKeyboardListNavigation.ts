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
  getNextLinearIndex,
  getPageStepCount,
  isContextMenuShortcut,
  isPlainActivationKey,
  scrollVirtualIndexIntoView,
} from "./keyboardNavigation";

export interface KeyboardListNavigationOptions<TItem> {
  canFocusItem?: ((item: TItem) => boolean) | undefined;
  defaultActiveKey?: string | null | undefined;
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

export interface KeyboardRovingItemProps {
  "data-keyboard-item-index": number;
  "data-keyboard-item-key": string;
  onFocus: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  tabIndex: number;
}

export interface KeyboardListItemBindingParams {
  index: number;
  key: string;
  onActivate?: (() => void) | undefined;
  onContextMenu?: (() => void) | undefined;
  onUnhandledKeyDown?:
    | ((event: ReactKeyboardEvent<HTMLElement>) => boolean | undefined)
    | undefined;
}

interface PendingFocusTarget {
  index: number;
  key: string | null;
}

function isSecondaryNestedControl(
  event: ReactKeyboardEvent<HTMLElement>,
): boolean {
  return (
    event.target !== event.currentTarget &&
    event.target instanceof Element &&
    event.target.closest("button, a, input, select, textarea") !==
      event.currentTarget
  );
}

function getLinearDirection(key: string): -1 | 1 {
  return key === "ArrowUp" || key === "PageUp" || key === "End" ? -1 : 1;
}

function findNextFocusableIndex<TItem>(params: {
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

function handleListItemKeyDown<TItem>(params: {
  binding: KeyboardListItemBindingParams;
  canFocusItem: ((item: TItem) => boolean) | undefined;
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
  if (event.defaultPrevented || isSecondaryNestedControl(event)) {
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
  if (binding.onUnhandledKeyDown?.(event)) {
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
  const rawNext = getNextLinearIndex({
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
  const resolved = findNextFocusableIndex({
    canFocusItem: params.canFocusItem,
    direction: getLinearDirection(event.key),
    items: params.items,
    offset: params.offset,
    startIndex: rawNext,
    totalCount: params.totalCount,
  });
  if (resolved !== null) {
    params.focusIndex(resolved);
  }
}

function resolveActiveKey<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  chosenKey: string | null;
  defaultActiveKey: string | null;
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
  if (params.chosenKey !== null && renderedKeys.has(params.chosenKey)) {
    return params.chosenKey;
  }
  if (
    params.defaultActiveKey !== null &&
    renderedKeys.has(params.defaultActiveKey)
  ) {
    return params.defaultActiveKey;
  }
  return firstFocusable;
}

function usePendingItemFocus(params: {
  items: ReadonlyArray<unknown>;
  offset: number;
  pendingFocus: PendingFocusTarget | null;
  resolveHostContainer: () => HTMLElement | null;
  setChosenKey: (key: string) => void;
  setPendingFocus: (target: PendingFocusTarget | null) => void;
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

interface NormalizedListNavOptions<TItem> {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  defaultActiveKey: string | null;
  frame: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  items: ReadonlyArray<TItem>;
  offset: number;
  primary: boolean;
  resetKey: unknown;
  rowHeight: number;
  stickyHeaderSelector: string | undefined;
  totalCount: number;
}

function normalizeListNavOptions<TItem>(
  options: KeyboardListNavigationOptions<TItem>,
): NormalizedListNavOptions<TItem> {
  return {
    canFocusItem: options.canFocusItem,
    defaultActiveKey: options.defaultActiveKey ?? null,
    frame: options.frame,
    getItemKey: options.getItemKey,
    items: options.items,
    offset: options.offset ?? 0,
    primary: options.primary ?? false,
    resetKey: options.resetKey,
    rowHeight: options.rowHeight ?? 36,
    stickyHeaderSelector:
      "stickyHeaderSelector" in options
        ? options.stickyHeaderSelector
        : "thead",
    totalCount: options.totalCount ?? options.items.length,
  };
}

function useTrackedListFocusState(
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
  }

  return { chosenKey, pendingFocus, setChosenKey, setPendingFocus };
}

function useListFocusController<TItem>(
  options: NormalizedListNavOptions<TItem>,
) {
  const {
    defaultActiveKey,
    frame,
    getItemKey,
    items,
    offset,
    resetKey,
    rowHeight,
    stickyHeaderSelector,
    totalCount,
  } = options;
  const containerRef = useRef<HTMLElement | null>(null);
  const { chosenKey, pendingFocus, setChosenKey, setPendingFocus } =
    useTrackedListFocusState(resetKey, defaultActiveKey);
  const setContainerNode = useCallback((node: HTMLElement | null) => {
    containerRef.current = node;
  }, []);
  const resolveHostContainer = useCallback(
    () => containerRef.current ?? frame ?? null,
    [frame],
  );

  usePendingItemFocus({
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
        lineIndex: clamped,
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
      setChosenKey,
      setPendingFocus,
      stickyHeaderSelector,
      totalCount,
    ],
  );

  const focusKey = useCallback(
    (key: string, globalIndex?: number) => {
      const localIdx = items.findIndex((item) => getItemKey(item) === key);
      if (localIdx >= 0) focusIndex(offset + localIdx, key);
      else if (globalIndex !== undefined) focusIndex(globalIndex, key);
    },
    [focusIndex, getItemKey, items, offset],
  );

  return { chosenKey, focusIndex, focusKey, setChosenKey, setContainerNode };
}

/**
 * Shared roving-tabindex keyboard navigation for 1D lists and tables — works
 * identically on plain tables, in-memory virtualized lists, and async windowed
 * SQLite tables.
 */
export function useKeyboardListNavigation<TItem>(
  rawOptions: KeyboardListNavigationOptions<TItem>,
) {
  const options = normalizeListNavOptions(rawOptions);
  const focus = useListFocusController(options);
  const {
    canFocusItem,
    defaultActiveKey,
    frame,
    getItemKey,
    items,
    offset,
    primary,
    rowHeight,
    stickyHeaderSelector,
    totalCount,
  } = options;

  const activeKey = useMemo(
    () =>
      resolveActiveKey({
        canFocusItem,
        chosenKey: focus.chosenKey,
        defaultActiveKey,
        getItemKey,
        items,
      }),
    [canFocusItem, focus.chosenKey, defaultActiveKey, getItemKey, items],
  );

  const getItemProps = useCallback(
    (binding: KeyboardListItemBindingParams): KeyboardRovingItemProps => ({
      "data-keyboard-item-index": binding.index,
      "data-keyboard-item-key": binding.key,
      onFocus: () => focus.setChosenKey(binding.key),
      onKeyDown: (event) =>
        handleListItemKeyDown({
          binding,
          canFocusItem,
          event,
          focusIndex: focus.focusIndex,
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
      focus.focusIndex,
      focus.setChosenKey,
      frame,
      items,
      offset,
      rowHeight,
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
    focusIndex: focus.focusIndex,
    focusKey: focus.focusKey,
    getItemProps,
    setContainerNode: focus.setContainerNode,
  };
}
