import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { swallowHeldKeyRepeat } from "./swallowHeldKeyRepeat";

const DEFAULT_PAGE_STEP = 10;

type KeyboardShortcutEvent = Pick<
  KeyboardEvent | ReactKeyboardEvent,
  "altKey" | "ctrlKey" | "key" | "metaKey" | "repeat" | "shiftKey"
>;

/**
 * True for keyboard shortcuts that open an item's context/actions menu:
 * the native `ContextMenu` key, `Shift+F10` (ARIA/desktop standard), or
 * `Alt+Enter` (ergonomic on laptop keyboards without a Menu or bare F10 key).
 */
export function isContextMenuShortcut(event: KeyboardShortcutEvent): boolean {
  if (event.ctrlKey || event.metaKey) {
    return false;
  }
  if (event.key === "ContextMenu" && !event.altKey && !event.shiftKey) {
    return true;
  }
  if (event.key === "F10" && event.shiftKey && !event.altKey) {
    return true;
  }
  return event.key === "Enter" && event.altKey && !event.shiftKey;
}

/**
 * True for unmodified, non-repeating Enter or Space activation (never Alt+Enter,
 * Ctrl+Enter, or held key-repeat events).
 */
export function isPlainActivationKey(event: KeyboardShortcutEvent): boolean {
  return (
    !event.repeat &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    (event.key === "Enter" || event.key === " ")
  );
}

/**
 * Computes the next 0-based index for 1D vertical navigation keys, or null when
 * the key is not a vertical navigation key.
 */
export function getNextLinearIndex(params: {
  currentIndex: number;
  key: string;
  pageSize: number;
  totalCount: number;
}): number | null {
  const { currentIndex, key, pageSize, totalCount } = params;
  if (totalCount <= 0) {
    return null;
  }
  const maxIndex = totalCount - 1;
  const clamped = Math.min(maxIndex, Math.max(0, currentIndex));

  switch (key) {
    case "ArrowDown":
      return Math.min(maxIndex, clamped + 1);
    case "Home":
      return 0;
    case "End":
      return maxIndex;
    case "PageDown":
      return Math.min(maxIndex, clamped + Math.max(1, pageSize));
    case "PageUp":
      return Math.max(0, clamped - Math.max(1, pageSize));
    default:
      return null;
  }
}

/**
 * Computes the next 0-based index for 2D grid navigation keys, or null when the
 * key is not a grid navigation key.
 */
export function getNextGridIndex(params: {
  columns: number;
  currentIndex: number;
  key: string;
  pageSize: number;
  totalCount: number;
}): number | null {
  const { currentIndex, key, pageSize, totalCount } = params;
  if (totalCount <= 0) {
    return null;
  }
  const columns = Math.max(1, params.columns);
  const maxIndex = totalCount - 1;
  const clamped = Math.min(maxIndex, Math.max(0, currentIndex));

  switch (key) {
    case "ArrowRight":
      return Math.min(maxIndex, clamped + 1);
    case "ArrowLeft":
      return Math.max(0, clamped - 1);
    case "ArrowDown":
      return Math.min(maxIndex, clamped + columns);
    case "Home":
      return 0;
    case "End":
      return maxIndex;
    case "PageDown":
      return Math.min(maxIndex, clamped + Math.max(1, pageSize) * columns);
    case "PageUp":
      return Math.max(0, clamped - Math.max(1, pageSize) * columns);
    default:
      return null;
  }
}

function measureStickyHeaderHeight(
  frame: HTMLElement,
  stickyHeaderSelector?: string,
): number {
  if (!stickyHeaderSelector) {
    return 0;
  }
  const header = frame.querySelector<HTMLElement>(stickyHeaderSelector);
  if (!header) {
    return 0;
  }
  const rectHeight = header.getBoundingClientRect().height;
  return rectHeight > 0 ? rectHeight : header.offsetHeight;
}

/**
 * Number of rows/lines to jump on PageUp / PageDown inside `frame`.
 */
export function getPageStepCount(params: {
  frame: HTMLElement | null | undefined;
  rowHeight: number;
  stickyHeaderSelector?: string | undefined;
}): number {
  const { frame, rowHeight, stickyHeaderSelector } = params;
  if (!frame || rowHeight <= 0 || frame.clientHeight <= 0) {
    return DEFAULT_PAGE_STEP;
  }
  const headerHeight = measureStickyHeaderHeight(frame, stickyHeaderSelector);
  const visibleHeight = Math.max(rowHeight, frame.clientHeight - headerHeight);
  return Math.max(1, Math.floor(visibleHeight / rowHeight) - 1);
}

/**
 * Scrolls `frame` minimally so virtualized line `lineIndex` sits completely
 * below any sticky header (`<thead>` or `.mini-app-item-grid-header`) and
 * above the viewport's bottom edge.
 */
export function scrollVirtualIndexIntoView(params: {
  frame: HTMLElement | null | undefined;
  lineIndex: number;
  rowHeight: number;
  stickyHeaderSelector?: string | undefined;
}): void {
  const { frame, lineIndex, rowHeight, stickyHeaderSelector } = params;
  if (!frame || rowHeight <= 0 || lineIndex < 0) {
    return;
  }
  const headerHeight = measureStickyHeaderHeight(frame, stickyHeaderSelector);
  const rowTop = lineIndex * rowHeight;
  const rowBottom = rowTop + rowHeight;

  if (frame.clientHeight <= 0) {
    // Unmeasured (e.g. headless DOM tests without layout): still pull
    // scrollTop back when the requested row sits above it.
    if (rowTop < frame.scrollTop) {
      frame.scrollTop = rowTop;
      frame.dispatchEvent(new Event("scroll"));
    }
    return;
  }

  const visibleHeight = Math.max(rowHeight, frame.clientHeight - headerHeight);
  let nextScrollTop = frame.scrollTop;
  if (rowTop < frame.scrollTop) {
    nextScrollTop = rowTop;
  } else if (rowBottom > frame.scrollTop + visibleHeight) {
    nextScrollTop = Math.max(0, rowBottom - visibleHeight);
  }

  if (nextScrollTop !== frame.scrollTop) {
    frame.scrollTop = nextScrollTop;
    frame.dispatchEvent(new Event("scroll"));
  }
}

/**
 * Finds the focusable item element tagged with `data-keyboard-item-key={key}`
 * inside `container`, without relying on CSS selector escaping for opaque IDs.
 */
export function findKeyboardItemElement(
  container: HTMLElement | null,
  key: string,
): HTMLElement | null {
  if (!container) {
    return null;
  }
  const nodes = container.querySelectorAll<HTMLElement>(
    "[data-keyboard-item-key]",
  );
  for (const node of nodes) {
    if (node.getAttribute("data-keyboard-item-key") === key) {
      return node;
    }
  }
  return null;
}

/**
 * Finds the focusable item element tagged with `data-keyboard-item-index`
 * inside `container`.
 */
export function findKeyboardItemByIndex(
  container: HTMLElement | null,
  index: number,
): HTMLElement | null {
  if (!container) {
    return null;
  }
  return container.querySelector<HTMLElement>(
    `[data-keyboard-item-index="${index}"]`,
  );
}

export interface PendingFocusTarget {
  direction: -1 | 1;
  index: number;
  key: string | null;
  reversed?: boolean | undefined;
}

export function findNextFocusableIndex<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  direction: -1 | 1;
  host?: HTMLElement | null | undefined;
  items: ReadonlyArray<TItem>;
  offset: number;
  requireMountedInWindow?: boolean | undefined;
  startIndex: number;
  totalCount: number;
}): number | null {
  const {
    canFocusItem,
    direction,
    host,
    items,
    offset,
    requireMountedInWindow = false,
    startIndex,
    totalCount,
  } = params;
  if (totalCount <= 0 || startIndex < 0 || startIndex >= totalCount) {
    return null;
  }
  if (!canFocusItem && !requireMountedInWindow) {
    return startIndex;
  }
  for (
    let candidate = startIndex;
    candidate >= 0 && candidate < totalCount;
    candidate += direction
  ) {
    const item = items[candidate - offset];
    if (item === undefined) {
      return candidate;
    }
    if (canFocusItem && !canFocusItem(item)) {
      continue;
    }
    if (
      requireMountedInWindow &&
      !findKeyboardItemByIndex(host ?? null, candidate)
    ) {
      continue;
    }
    return candidate;
  }
  return null;
}

function findNearestFocusableInGridRow(params: {
  column: number;
  columns: number;
  isFocusable: (index: number) => boolean;
  rowEnd: number;
  rowStart: number;
}): number | null {
  const { column, columns, isFocusable, rowEnd, rowStart } = params;
  for (let delta = 0; delta < columns; delta += 1) {
    const left = rowStart + column - delta;
    if (left >= rowStart && left <= rowEnd && isFocusable(left)) {
      return left;
    }
    const right = rowStart + column + delta;
    if (
      delta > 0 &&
      right >= rowStart &&
      right <= rowEnd &&
      isFocusable(right)
    ) {
      return right;
    }
  }
  return null;
}

/**
 * Finds the focusable tile index on the nearest row above `currentIndex` in a
 * `columns`-wide grid, preferring the same column and then the nearest column
 * in that row, or `null` when no row above has a focusable tile.
 */
export function findGridArrowUpIndex<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  columns: number;
  currentIndex: number;
  items: ReadonlyArray<TItem>;
  offset: number;
  totalCount: number;
}): number | null {
  const { canFocusItem, items, offset, totalCount } = params;
  if (totalCount <= 0) {
    return null;
  }
  const columns = Math.max(1, params.columns);
  const clamped = Math.min(totalCount - 1, Math.max(0, params.currentIndex));
  const column = clamped % columns;
  const isFocusable = (candidate: number): boolean => {
    const item = items[candidate - offset];
    return item === undefined || !canFocusItem || canFocusItem(item);
  };

  for (
    let targetRow = Math.floor(clamped / columns) - 1;
    targetRow >= 0;
    targetRow -= 1
  ) {
    const rowStart = targetRow * columns;
    const match = findNearestFocusableInGridRow({
      column,
      columns,
      isFocusable,
      rowEnd: Math.min(totalCount - 1, rowStart + columns - 1),
      rowStart,
    });
    if (match !== null) {
      return match;
    }
  }
  return null;
}

/**
 * ArrowUp in a roving composite: moves to the row above, or from the topmost
 * focusable row hands focus to `onExitTop` (the host's search box), held or
 * not, so holding ArrowUp runs all the way up. The rest of a held key's repeat
 * is then swallowed so it does not move the search box's caret.
 */
export function applyCompositeArrowUp(params: {
  currentIndex: number;
  event: Pick<
    ReactKeyboardEvent<Element>,
    "currentTarget" | "preventDefault" | "stopPropagation"
  >;
  focusIndex: (
    targetIndex: number,
    targetKey?: string | null,
    direction?: -1 | 1,
  ) => void;
  onExitTop: (() => boolean) | undefined;
  previousIndex: number | null;
}): void {
  params.event.preventDefault();
  params.event.stopPropagation();
  if (params.previousIndex !== null) {
    params.focusIndex(params.previousIndex, undefined, -1);
    return;
  }
  if (params.onExitTop?.()) {
    const focused = params.event.currentTarget.ownerDocument.activeElement;
    if (focused instanceof HTMLElement) {
      swallowHeldKeyRepeat(focused, "ArrowUp");
    }
    return;
  }
  params.focusIndex(params.currentIndex, undefined, -1);
}

export function resolvePendingFocusFallback<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  host: HTMLElement | null;
  items: ReadonlyArray<TItem>;
  offset: number;
  pendingFocus: PendingFocusTarget;
  totalCount: number;
}): { direction: -1 | 1; index: number; reversed: boolean } | null {
  const { canFocusItem, host, items, offset, pendingFocus, totalCount } =
    params;
  if (totalCount <= 0) {
    return null;
  }
  const forwardStart =
    pendingFocus.index >= totalCount && pendingFocus.direction === -1
      ? totalCount - 1
      : pendingFocus.index + pendingFocus.direction;
  const forward = findNextFocusableIndex({
    canFocusItem,
    direction: pendingFocus.direction,
    host,
    items,
    offset,
    requireMountedInWindow: true,
    startIndex: forwardStart,
    totalCount,
  });
  if (forward !== null) {
    return {
      direction: pendingFocus.direction,
      index: forward,
      reversed: Boolean(pendingFocus.reversed),
    };
  }
  if (pendingFocus.reversed) {
    return null;
  }
  const reverseDir: -1 | 1 = pendingFocus.direction === 1 ? -1 : 1;
  const reverseStart = Math.min(
    totalCount - 1,
    Math.max(0, pendingFocus.index + reverseDir),
  );
  const reverse = findNextFocusableIndex({
    canFocusItem,
    direction: reverseDir,
    host,
    items,
    offset,
    requireMountedInWindow: true,
    startIndex: reverseStart,
    totalCount,
  });
  return reverse !== null
    ? { direction: reverseDir, index: reverse, reversed: true }
    : null;
}

export function resolveCompositeActiveKey<TItem>(params: {
  canFocusItem: ((item: TItem) => boolean) | undefined;
  chosenKey: string | null;
  defaultActiveKey?: string | null | undefined;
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
    params.defaultActiveKey !== undefined &&
    params.defaultActiveKey !== null &&
    renderedKeys.has(params.defaultActiveKey)
  ) {
    return params.defaultActiveKey;
  }
  return firstFocusable;
}
