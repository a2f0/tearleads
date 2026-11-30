import { triggerKeyboardContextMenu } from "@tearleads/windowing";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useMemo,
} from "react";
import { useTouchRowHeight } from "../../../navigation/useTouchRowHeight";
import {
  type KeyboardRovingItemProps,
  useCompositeContainerProps,
  useKeyboardCompositeController,
} from "./keyboardCompositeState";
import {
  findNextFocusableIndex,
  getNextGridIndex,
  getPageStepCount,
  isContextMenuShortcut,
  isPlainActivationKey,
  resolveCompositeActiveKey,
} from "./keyboardNavigation";

export interface KeyboardGridNavigationOptions<TItem> {
  canFocusItem?: ((item: TItem) => boolean) | undefined;
  columns: number;
  frame?: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  items: ReadonlyArray<TItem>;
  offset?: number | undefined;
  onExitTop?: (() => boolean) | undefined;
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

function getGridDirection(key: string): -1 | 1 {
  return key === "ArrowLeft" ||
    key === "ArrowUp" ||
    key === "PageUp" ||
    key === "End"
    ? -1
    : 1;
}

function handleGridArrowUp<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  columns: number;
  currentIndex: number;
  event: ReactKeyboardEvent<HTMLElement>;
  focusIndex: (
    targetIndex: number,
    targetKey?: string | null,
    direction?: -1 | 1,
  ) => void;
  items: ReadonlyArray<TItem>;
  offset: number;
  onExitTop: (() => boolean) | undefined;
  totalCount: number;
}): boolean {
  if (params.event.key !== "ArrowUp" || params.totalCount <= 0) {
    return false;
  }
  const clamped = Math.min(
    params.totalCount - 1,
    Math.max(0, params.currentIndex),
  );
  const rowStart = Math.floor(clamped / params.columns) * params.columns;
  if (rowStart === 0) {
    if (!params.onExitTop?.()) {
      return false;
    }
    params.event.preventDefault();
    params.event.stopPropagation();
    return true;
  }
  const resolved =
    findNextFocusableIndex({
      canFocusItem: params.canFocusItem,
      direction: -1,
      items: params.items,
      offset: params.offset,
      startIndex: clamped - params.columns,
      totalCount: params.totalCount,
    }) ??
    findNextFocusableIndex({
      canFocusItem: params.canFocusItem,
      direction: -1,
      items: params.items,
      offset: params.offset,
      startIndex: rowStart - 1,
      totalCount: params.totalCount,
    });
  if (resolved !== null) {
    params.event.preventDefault();
    params.event.stopPropagation();
    params.focusIndex(resolved, undefined, -1);
    return true;
  }
  if (!params.onExitTop?.()) {
    return false;
  }
  params.event.preventDefault();
  params.event.stopPropagation();
  return true;
}

function handleGridItemKeyDown<TItem>(params: {
  binding: KeyboardGridItemBindingParams;
  canFocusItem: ((item: TItem) => boolean) | undefined;
  columns: number;
  event: ReactKeyboardEvent<HTMLElement>;
  focusIndex: (
    targetIndex: number,
    targetKey?: string | null,
    direction?: -1 | 1,
  ) => void;
  frame: HTMLElement | null | undefined;
  items: ReadonlyArray<TItem>;
  offset: number;
  onExitTop: (() => boolean) | undefined;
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
    if (binding.onContextMenu) binding.onContextMenu();
    else triggerKeyboardContextMenu(event.currentTarget);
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
  if (
    handleGridArrowUp({
      canFocusItem: params.canFocusItem,
      columns: params.columns,
      currentIndex: binding.index,
      event,
      focusIndex: params.focusIndex,
      items: params.items,
      offset: params.offset,
      onExitTop: params.onExitTop,
      totalCount: params.totalCount,
    })
  ) {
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
  const direction = getGridDirection(event.key);
  const resolved = findNextFocusableIndex({
    canFocusItem: params.canFocusItem,
    direction,
    items: params.items,
    offset: params.offset,
    startIndex: rawNext,
    totalCount: params.totalCount,
  });
  if (resolved !== null) {
    params.focusIndex(resolved, undefined, direction);
  }
}

function normalizeGridNavOptions<TItem>(
  options: KeyboardGridNavigationOptions<TItem>,
) {
  return {
    canFocusItem: options.canFocusItem,
    frame: options.frame,
    getItemKey: options.getItemKey,
    items: options.items,
    offset: options.offset ?? 0,
    onExitTop: options.onExitTop,
    primary: options.primary ?? false,
    resetKey: options.resetKey,
    rowHeight: options.rowHeight ?? 136,
    safeColumns: Math.max(1, options.columns),
    stickyHeaderSelector:
      options.stickyHeaderSelector ?? ".mini-app-item-grid-header",
    totalCount: options.totalCount ?? options.items.length,
  };
}

/**
 * Shared 2D roving-tabindex keyboard navigation for tile grids (Explorer item
 * grid, Blob grid, Search grid, New Structured Document picker).
 */
export function useKeyboardGridNavigation<TItem>(
  rawOptions: KeyboardGridNavigationOptions<TItem>,
) {
  const options = normalizeGridNavOptions(rawOptions);
  const rowHeight = useTouchRowHeight(options.rowHeight);
  const {
    canFocusItem,
    frame,
    getItemKey,
    items,
    offset,
    onExitTop,
    primary,
    safeColumns,
    stickyHeaderSelector,
    totalCount,
  } = options;
  const getLineIndex = useCallback(
    (index: number) => Math.floor(index / safeColumns),
    [safeColumns],
  );
  const focus = useKeyboardCompositeController({
    ...options,
    getLineIndex,
    rowHeight,
  });
  const activeKey = useMemo(
    () =>
      resolveCompositeActiveKey({
        canFocusItem,
        chosenKey: focus.chosenKey,
        getItemKey,
        items,
      }),
    [canFocusItem, focus.chosenKey, getItemKey, items],
  );
  const getItemProps = useCallback(
    (binding: KeyboardGridItemBindingParams): KeyboardRovingItemProps => ({
      "data-keyboard-item-index": binding.index,
      "data-keyboard-item-key": binding.key,
      onFocus: () => focus.handleItemFocus(binding.key),
      onKeyDown: (event) =>
        handleGridItemKeyDown({
          binding,
          canFocusItem,
          columns: safeColumns,
          event,
          focusIndex: focus.focusIndex,
          frame,
          items,
          offset,
          onExitTop,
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
      focus.handleItemFocus,
      frame,
      items,
      offset,
      onExitTop,
      rowHeight,
      safeColumns,
      stickyHeaderSelector,
      totalCount,
    ],
  );
  const containerProps = useCompositeContainerProps(primary);
  return {
    activeKey,
    containerProps,
    focusIndex: focus.focusIndex,
    getItemProps,
    setContainerNode: focus.setContainerNode,
  };
}
