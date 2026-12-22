import { type Ref, useEffect, useState } from "react";
import {
  getMiniAppItemGridColumns,
  getMiniAppItemGridItemWindow,
} from "../../../components/mini-app/item-view/MiniAppItemGrid";
import type { MiniAppItemView } from "../../../components/mini-app/item-view/miniAppItemView";
import { useMiniAppItemViewLayout } from "../../../components/mini-app/item-view/useMiniAppItemViewLayout";
import { shouldFoldCompactRows } from "../../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualWindowRange,
  useMiniAppVirtualWindow,
} from "../../../components/mini-app/virtual/MiniAppVirtual";

const SEARCH_RESULT_ROW_HEIGHT = 56;

export interface SearchResultsViewport {
  readonly columns: number;
  readonly compact: boolean;
  readonly frame: HTMLDivElement | null;
  readonly frameRef: Ref<HTMLDivElement>;
  /** The window of matches the visible rows need, in items. */
  readonly itemRange: { readonly limit: number; readonly offset: number };
  readonly resetKey: string;
  readonly rowHeight: number;
  readonly scrollTop: number;
  readonly view: MiniAppItemView;
}

/**
 * Measure the results frame and turn its scroll position into the window of
 * matches to fetch. `resetKey` names the query and scope: a new one starts the
 * list again at the top.
 */
export function useSearchResultsViewport(params: {
  readonly resetKey: string;
  readonly view: MiniAppItemView;
}): SearchResultsViewport {
  const { view } = params;
  const [narrowFrame, setNarrowFrame] = useState(false);
  const [measuredBox, setMeasuredBox] = useState({
    frameWidth: 0,
    viewportHeight: 0,
  });
  const { compact, rowHeight } = useMiniAppItemViewLayout(narrowFrame, view);
  // A result row carries a snippet under its title, so rows stay two lines
  // tall even in the dense view, folded or not.
  const effectiveRowHeight =
    view === "rows" ? Math.max(rowHeight, SEARCH_RESULT_ROW_HEIGHT) : rowHeight;
  const resetKey = `${params.resetKey}:${view === "grid" ? "grid" : "rows"}`;
  const {
    frame,
    frameRef,
    frameWidth,
    limit,
    offset,
    scrollTop,
    viewportHeight,
  } = useMiniAppVirtualWindow({
    resetKey,
    rowHeight: effectiveRowHeight,
  });

  useEffect(() => {
    setNarrowFrame((current) => shouldFoldCompactRows(frameWidth, current));
  }, [frameWidth]);

  // Keep the last measured viewport box across empty-state swaps where the
  // virtual frame unmounts; otherwise resetting height/width to 0 shrinks
  // `limit`, retriggers the search, remounts the frame, and loops forever.
  useEffect(() => {
    if (frame === null || (frameWidth === 0 && viewportHeight === 0)) {
      return;
    }
    setMeasuredBox((current) =>
      current.frameWidth === frameWidth &&
      current.viewportHeight === viewportHeight
        ? current
        : { frameWidth, viewportHeight },
    );
  }, [frame, frameWidth, viewportHeight]);

  const effectiveFrameWidth =
    frameWidth > 0 ? frameWidth : measuredBox.frameWidth;
  const effectiveLimit =
    viewportHeight > 0
      ? limit
      : getMiniAppVirtualWindowRange({
          rowHeight: effectiveRowHeight,
          scrollTop: 0,
          viewportHeight: measuredBox.viewportHeight,
        }).limit;
  const columns =
    view === "grid" ? getMiniAppItemGridColumns(effectiveFrameWidth) : 1;
  const itemRange = getMiniAppItemGridItemWindow({
    columns,
    limit: effectiveLimit,
    offset,
  });

  return {
    columns,
    compact,
    frame,
    frameRef,
    itemRange,
    resetKey,
    rowHeight: effectiveRowHeight,
    scrollTop,
    view,
  };
}
