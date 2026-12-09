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
  applyCompositeArrowUp,
  findNextFocusableIndex,
  getNextLinearIndex,
  getPageStepCount,
  isContextMenuShortcut,
  isPlainActivationKey,
  resolveCompositeActiveKey,
} from "./keyboardNavigation";

export type { KeyboardRovingItemProps };

export interface KeyboardListNavigationOptions<TItem> {
  canFocusItem?: ((item: TItem) => boolean) | undefined;
  defaultActiveKey?: string | null | undefined;
  frame?: HTMLElement | null | undefined;
  getItemKey: (item: TItem) => string;
  items: ReadonlyArray<TItem>;
  offset?: number | undefined;
  /**
   * Called on plain ArrowUp, tapped or held, from the topmost focusable row.
   * Focus the target synchronously and return whether it took focus; the rest
   * of a held key's repeat is then swallowed on the newly focused element.
   */
  onExitTop?: (() => boolean) | undefined;
  primary?: boolean | undefined;
  resetKey?: unknown;
  rowHeight?: number | undefined;
  stickyHeaderSelector?: string | undefined;
  totalCount?: number | undefined;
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

const identityLineIndex = (index: number): number => index;

function isSecondaryNestedControl(
  event: ReactKeyboardEvent<HTMLElement>,
): boolean {
  if (
    event.target === event.currentTarget ||
    !(event.target instanceof Element)
  ) {
    return false;
  }
  const nested = event.target.closest("button, a, input, select, textarea");
  return nested !== null && nested !== event.currentTarget;
}

function getLinearDirection(key: string): -1 | 1 {
  return key === "PageUp" || key === "End" ? -1 : 1;
}

function handleListArrowUp<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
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
  const previous = findNextFocusableIndex({
    canFocusItem: params.canFocusItem,
    direction: -1,
    items: params.items,
    offset: params.offset,
    startIndex: Math.min(params.totalCount, params.currentIndex) - 1,
    totalCount: params.totalCount,
  });
  applyCompositeArrowUp({
    currentIndex: Math.min(
      params.totalCount - 1,
      Math.max(0, params.currentIndex),
    ),
    event: params.event,
    focusIndex: params.focusIndex,
    onExitTop: params.onExitTop,
    previousIndex: previous,
  });
  return true;
}

function handleListItemKeyDown<TItem>(params: {
  binding: KeyboardListItemBindingParams;
  canFocusItem: ((item: TItem) => boolean) | undefined;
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
  if (event.defaultPrevented || isSecondaryNestedControl(event)) {
    return;
  }
  if (isContextMenuShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    if (binding.onContextMenu) binding.onContextMenu();
    else triggerKeyboardContextMenu(event.currentTarget);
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
  if (
    handleListArrowUp({
      canFocusItem: params.canFocusItem,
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
  const direction = getLinearDirection(event.key);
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

function normalizeListNavOptions<TItem>(
  options: KeyboardListNavigationOptions<TItem>,
) {
  return {
    canFocusItem: options.canFocusItem,
    defaultActiveKey: options.defaultActiveKey ?? null,
    frame: options.frame,
    getItemKey: options.getItemKey,
    items: options.items,
    offset: options.offset ?? 0,
    onExitTop: options.onExitTop,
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

/**
 * Shared roving-tabindex keyboard navigation for 1D lists and tables — works
 * identically on plain tables, in-memory virtualized lists, and async windowed
 * SQLite tables.
 */
export function useKeyboardListNavigation<TItem>(
  rawOptions: KeyboardListNavigationOptions<TItem>,
) {
  const options = normalizeListNavOptions(rawOptions);
  const rowHeight = useTouchRowHeight(options.rowHeight);
  const {
    canFocusItem,
    defaultActiveKey,
    frame,
    getItemKey,
    items,
    offset,
    onExitTop,
    primary,
    stickyHeaderSelector,
    totalCount,
  } = options;

  const focus = useKeyboardCompositeController({
    ...options,
    getLineIndex: identityLineIndex,
    rowHeight,
  });

  const activeKey = useMemo(
    () =>
      resolveCompositeActiveKey({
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
      onFocus: () => focus.handleItemFocus(binding.key),
      onKeyDown: (event) =>
        handleListItemKeyDown({
          binding,
          canFocusItem,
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
      stickyHeaderSelector,
      totalCount,
    ],
  );

  const containerProps = useCompositeContainerProps(primary);

  return {
    activeKey,
    containerProps,
    focusIndex: focus.focusIndex,
    focusKey: focus.focusKey,
    getContainerNode: focus.getContainerNode,
    getItemProps,
    setContainerNode: focus.setContainerNode,
  };
}
