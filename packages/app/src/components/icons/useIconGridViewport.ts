import { useCallback, useEffect, useState } from "react";

const DEFAULT_COLUMNS = 4;
const DEFAULT_VIEWPORT_HEIGHT = 360;
const MIN_TILE_WIDTH = 92;
export const GRID_GAP_PX = 6;

function computeColumnsForWidth(width: number): number {
  if (width <= 0) {
    return DEFAULT_COLUMNS;
  }
  return Math.max(
    2,
    Math.floor((width + GRID_GAP_PX) / (MIN_TILE_WIDTH + GRID_GAP_PX)),
  );
}

/**
 * Measures the picker's scrolling viewport: how many tile columns fit and how
 * tall it is, re-measured on resize, with its scroll offset for virtualizing
 * rows. A new `resetKey` (subject, pack, or query) scrolls back to the top.
 */
export function useIconGridViewport(resetKey: string) {
  const [viewportElement, setViewportElement] = useState<HTMLDivElement | null>(
    null,
  );
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportSize, setViewportSize] = useState({
    columns: DEFAULT_COLUMNS,
    height: DEFAULT_VIEWPORT_HEIGHT,
  });

  useEffect(() => {
    if (!viewportElement) {
      return;
    }

    const measure = () => {
      const nextColumns = computeColumnsForWidth(viewportElement.clientWidth);
      const nextHeight =
        viewportElement.clientHeight > 0
          ? viewportElement.clientHeight
          : DEFAULT_VIEWPORT_HEIGHT;
      setViewportSize((current) =>
        current.columns === nextColumns && current.height === nextHeight
          ? current
          : { columns: nextColumns, height: nextHeight },
      );
    };

    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(viewportElement);
    return () => observer.disconnect();
  }, [viewportElement]);

  useEffect(() => {
    void resetKey;
    if (viewportElement) {
      viewportElement.scrollTop = 0;
    }
    setScrollTop(0);
  }, [resetKey, viewportElement]);

  const handleScroll = useCallback(() => {
    if (viewportElement) {
      setScrollTop(viewportElement.scrollTop);
    }
  }, [viewportElement]);

  return {
    columns: viewportSize.columns,
    handleScroll,
    scrollTop,
    setViewportElement,
    viewportHeight: viewportSize.height,
  };
}
