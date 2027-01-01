import { useMemo } from "react";
import { findGridArrowUpIndex, getNextGridIndex } from "./keyboardNavigation";
import {
  type KeyboardCompositeItemBindingParams,
  type KeyboardCompositeNavigationBaseOptions,
  type KeyboardRovingStrategy,
  useKeyboardRovingNavigation,
} from "./useKeyboardRovingNavigation";

export interface KeyboardGridNavigationOptions<TItem>
  extends KeyboardCompositeNavigationBaseOptions<TItem> {
  columns: number;
}

export type KeyboardGridItemBindingParams = KeyboardCompositeItemBindingParams;

function getGridDirection(key: string): -1 | 1 {
  return key === "ArrowLeft" || key === "PageUp" || key === "End" ? -1 : 1;
}

function createGridNavigationStrategy(
  columns: number,
): KeyboardRovingStrategy<KeyboardGridItemBindingParams> {
  return {
    findArrowUpIndex: (params) =>
      findGridArrowUpIndex({
        ...params,
        columns,
      }),
    getDirection: getGridDirection,
    getLineIndex: (index) => Math.floor(index / columns),
    getNextIndex: (params) =>
      getNextGridIndex({
        ...params,
        columns,
      }),
  };
}

/**
 * Shared 2D roving-tabindex keyboard navigation for tile grids (Explorer item
 * grid, Blob grid, Search grid, New Structured Document picker).
 */
export function useKeyboardGridNavigation<TItem>(
  options: KeyboardGridNavigationOptions<TItem>,
) {
  const safeColumns = Math.max(1, options.columns);
  const strategy = useMemo(
    () => createGridNavigationStrategy(safeColumns),
    [safeColumns],
  );
  const navigation = useKeyboardRovingNavigation(
    options,
    {
      defaultActiveKey: null,
      rowHeight: options.rowHeight ?? 136,
      stickyHeaderSelector:
        options.stickyHeaderSelector ?? ".mini-app-item-grid-header",
    },
    strategy,
  );
  return {
    activeKey: navigation.activeKey,
    containerProps: navigation.containerProps,
    focusIndex: navigation.focusIndex,
    getContainerNode: navigation.getContainerNode,
    getItemProps: navigation.getItemProps,
    setContainerNode: navigation.setContainerNode,
  };
}
