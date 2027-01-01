import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { KeyboardRovingItemProps } from "./keyboardCompositeState";
import {
  findNextFocusableIndex,
  getNextLinearIndex,
} from "./keyboardNavigation";
import {
  type KeyboardCompositeItemBindingParams,
  type KeyboardCompositeNavigationBaseOptions,
  type KeyboardRovingStrategy,
  useKeyboardRovingNavigation,
} from "./useKeyboardRovingNavigation";

export type { KeyboardRovingItemProps };

export interface KeyboardListNavigationOptions<TItem>
  extends KeyboardCompositeNavigationBaseOptions<TItem> {
  defaultActiveKey?: string | null | undefined;
}

export interface KeyboardListItemBindingParams
  extends KeyboardCompositeItemBindingParams {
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

const LIST_NAVIGATION_STRATEGY: KeyboardRovingStrategy<KeyboardListItemBindingParams> =
  {
    findArrowUpIndex: (params) =>
      findNextFocusableIndex({
        canFocusItem: params.canFocusItem,
        direction: -1,
        items: params.items,
        offset: params.offset,
        startIndex: Math.min(params.totalCount, params.currentIndex) - 1,
        totalCount: params.totalCount,
      }),
    getDirection: getLinearDirection,
    getLineIndex: identityLineIndex,
    getNextIndex: getNextLinearIndex,
    onBeforeActivation: (binding, event) => binding.onUnhandledKeyDown?.(event),
    shouldIgnoreKeyDown: isSecondaryNestedControl,
  };

/**
 * Shared roving-tabindex keyboard navigation for 1D lists and tables — works
 * identically on plain tables, in-memory virtualized lists, and async windowed
 * SQLite tables.
 */
export function useKeyboardListNavigation<TItem>(
  options: KeyboardListNavigationOptions<TItem>,
) {
  return useKeyboardRovingNavigation(
    options,
    {
      defaultActiveKey: options.defaultActiveKey ?? null,
      rowHeight: options.rowHeight ?? 36,
      stickyHeaderSelector:
        "stickyHeaderSelector" in options
          ? options.stickyHeaderSelector
          : "thead",
    },
    LIST_NAVIGATION_STRATEGY,
  );
}
