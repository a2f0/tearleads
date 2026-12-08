import type { KeyboardEvent as ReactKeyboardEvent } from "react";

function getMobileGridColumnCount(
  container: HTMLElement,
  links: HTMLElement[],
): number {
  const firstRect = links[0]?.getBoundingClientRect();
  if (firstRect && firstRect.height > 0) {
    let columns = 0;
    for (const link of links) {
      if (Math.abs(link.getBoundingClientRect().top - firstRect.top) < 2) {
        columns += 1;
      } else {
        break;
      }
    }
    if (columns >= 1) {
      return columns;
    }
  }
  const template = getComputedStyle(container).gridTemplateColumns.trim();
  const tracks = template ? template.split(/\s+/).filter(Boolean).length : 0;
  return tracks >= 2 ? tracks : 2;
}

function getNextNavItemIndex(params: {
  allowHorizontal: boolean;
  columns: number;
  count: number;
  current: number;
  key: string;
}): number | null {
  const { allowHorizontal, columns, count, current, key } = params;
  switch (key) {
    case "ArrowDown":
      return allowHorizontal
        ? Math.min(count - 1, current + columns)
        : (current + 1) % count;
    case "ArrowUp":
      return allowHorizontal
        ? Math.max(0, current - columns)
        : (current - 1 + count) % count;
    case "ArrowRight":
      return allowHorizontal ? Math.min(count - 1, current + 1) : null;
    case "ArrowLeft":
      return allowHorizontal ? Math.max(0, current - 1) : null;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * Moves focus through a launcher's links with the arrow keys, Home, and End.
 * `onExitTop`, when given, takes ArrowUp from a grid's first row (the launcher
 * sheet returns it to its search field).
 */
export function handleNavListKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  selector: string,
  allowHorizontal: boolean,
  onExitTop?: () => void,
): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return;
  }
  const links = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(selector),
  );
  const current =
    event.target instanceof HTMLElement ? links.indexOf(event.target) : -1;
  if (current < 0) {
    return;
  }
  const columns = allowHorizontal
    ? getMobileGridColumnCount(event.currentTarget, links)
    : 1;
  if (onExitTop && event.key === "ArrowUp" && current < columns) {
    event.preventDefault();
    event.stopPropagation();
    onExitTop();
    return;
  }
  if (links.length <= 1) {
    return;
  }
  const nextIndex = getNextNavItemIndex({
    allowHorizontal,
    columns,
    count: links.length,
    current,
    key: event.key,
  });
  const next = nextIndex !== null ? links[nextIndex] : undefined;
  if (!next) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  next.focus();
}
