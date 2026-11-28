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
  return key === "ArrowUp" || key === "PageUp" || key === "End" ? -1 : 1;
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

/**
 * Shared roving-tabindex keyboard navigation for 1D lists and tables — works
 * identically on plain tables, in-memory virtualized lists, and async windowed
 * SQLite tables.
 */
export function useKeyboardListNavigation<TItem>(
  options: KeyboardListNavigationOptions<TItem>,
) {
  const {
    canFocusItem,
    defaultActiveKey = null,
    frame,
    getItemKey,
    items,
    offset = 0,
    primary = false,
    resetKey,
  } = options;
  const rowHeight = useTouchRowHeight(options.rowHeight ?? 36);
  const stickyHeaderSelector =
    "stickyHeaderSelector" in options ? options.stickyHeaderSelector : "thead";
  const totalCount = options.totalCount ?? items.length;

  const focus = useKeyboardCompositeController({
    canFocusItem,
    defaultActiveKey,
    frame,
    getItemKey,
    getLineIndex: identityLineIndex,
    items,
    offset,
    resetKey,
    rowHeight,
    stickyHeaderSelector,
    totalCount,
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
    getItemProps,
    setContainerNode: focus.setContainerNode,
  };
}
