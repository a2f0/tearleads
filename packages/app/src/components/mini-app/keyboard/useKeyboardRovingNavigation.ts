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
  getPageStepCount,
  isContextMenuShortcut,
  isPlainActivationKey,
  resolveCompositeActiveKey,
} from "./keyboardNavigation";

export interface KeyboardCompositeNavigationBaseOptions<TItem> {
  canFocusItem?: ((item: TItem) => boolean) | undefined;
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

export interface KeyboardCompositeItemBindingParams {
  index: number;
  key: string;
  onActivate?: (() => void) | undefined;
  onContextMenu?: (() => void) | undefined;
}

export interface KeyboardRovingStrategy<
  TBinding extends KeyboardCompositeItemBindingParams,
> {
  findArrowUpIndex: <TItem>(params: {
    canFocusItem: ((item: TItem) => boolean) | undefined;
    currentIndex: number;
    items: ReadonlyArray<TItem>;
    offset: number;
    totalCount: number;
  }) => number | null;
  getDirection: (key: string) => -1 | 1;
  getLineIndex: (index: number) => number;
  getNextIndex: (params: {
    currentIndex: number;
    key: string;
    pageSize: number;
    totalCount: number;
  }) => number | null;
  onBeforeActivation?:
    | ((
        binding: TBinding,
        event: ReactKeyboardEvent<HTMLElement>,
      ) => boolean | undefined)
    | undefined;
  shouldIgnoreKeyDown?:
    | ((event: ReactKeyboardEvent<HTMLElement>) => boolean)
    | undefined;
}

interface ResolvedRovingConfig {
  defaultActiveKey: string | null;
  rowHeight: number;
  stickyHeaderSelector: string | undefined;
}

type RovingBaseOptionsInput<TItem> = Omit<
  KeyboardCompositeNavigationBaseOptions<TItem>,
  "rowHeight" | "stickyHeaderSelector"
>;

function normalizeRovingOptions<TItem>(
  options: RovingBaseOptionsInput<TItem>,
  resolved: ResolvedRovingConfig,
) {
  return {
    canFocusItem: options.canFocusItem,
    defaultActiveKey: resolved.defaultActiveKey,
    frame: options.frame,
    getItemKey: options.getItemKey,
    items: options.items,
    offset: options.offset ?? 0,
    onExitTop: options.onExitTop,
    primary: options.primary ?? false,
    resetKey: options.resetKey,
    rowHeight: resolved.rowHeight,
    stickyHeaderSelector: resolved.stickyHeaderSelector,
    totalCount: options.totalCount ?? options.items.length,
  };
}

function handleCompositeArrowUp<
  TItem,
  TBinding extends KeyboardCompositeItemBindingParams,
>(params: {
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
  strategy: KeyboardRovingStrategy<TBinding>;
  totalCount: number;
}): boolean {
  if (params.event.key !== "ArrowUp" || params.totalCount <= 0) {
    return false;
  }
  const previousIndex = params.strategy.findArrowUpIndex({
    canFocusItem: params.canFocusItem,
    currentIndex: params.currentIndex,
    items: params.items,
    offset: params.offset,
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
    previousIndex,
  });
  return true;
}

function handleCompositeItemKeyDown<
  TItem,
  TBinding extends KeyboardCompositeItemBindingParams,
>(params: {
  binding: TBinding;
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
  strategy: KeyboardRovingStrategy<TBinding>;
  totalCount: number;
}): void {
  const { binding, event, strategy } = params;
  if (event.defaultPrevented || strategy.shouldIgnoreKeyDown?.(event)) {
    return;
  }
  if (isContextMenuShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    if (binding.onContextMenu) binding.onContextMenu();
    else triggerKeyboardContextMenu(event.currentTarget);
    return;
  }
  if (strategy.onBeforeActivation?.(binding, event)) {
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
    handleCompositeArrowUp({
      canFocusItem: params.canFocusItem,
      currentIndex: binding.index,
      event,
      focusIndex: params.focusIndex,
      items: params.items,
      offset: params.offset,
      onExitTop: params.onExitTop,
      strategy,
      totalCount: params.totalCount,
    })
  ) {
    return;
  }
  const rawNext = strategy.getNextIndex({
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
  const direction = strategy.getDirection(event.key);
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

export function useKeyboardRovingNavigation<
  TItem,
  TBinding extends KeyboardCompositeItemBindingParams,
>(
  rawOptions: RovingBaseOptionsInput<TItem>,
  resolved: ResolvedRovingConfig,
  strategy: KeyboardRovingStrategy<TBinding>,
) {
  const options = normalizeRovingOptions(rawOptions, resolved);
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
    getLineIndex: strategy.getLineIndex,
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
    [canFocusItem, defaultActiveKey, focus.chosenKey, getItemKey, items],
  );
  const getItemProps = useCallback(
    (binding: TBinding): KeyboardRovingItemProps => ({
      "data-keyboard-item-index": binding.index,
      "data-keyboard-item-key": binding.key,
      onFocus: () => focus.handleItemFocus(binding.key),
      onKeyDown: (event) =>
        handleCompositeItemKeyDown({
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
          strategy,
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
      strategy,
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
