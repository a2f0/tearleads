import type {
  BlobInfo,
  BlobInfoInput,
  BlobInfoList,
  BlobInfoSort,
  BlobInfoSortKey,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer, useState } from "react";
import {
  getMiniAppItemGridColumns,
  getMiniAppItemGridItemWindow,
} from "../../../../components/mini-app/item-view/MiniAppItemGrid";
import { useMiniAppItemView } from "../../../../components/mini-app/item-view/miniAppItemView";
import { useMiniAppItemViewLayout } from "../../../../components/mini-app/item-view/useMiniAppItemViewLayout";
import { shouldFoldCompactRows } from "../../../../components/mini-app/MiniAppTable";
import { useMiniAppVirtualWindow } from "../../../../components/mini-app/virtual/MiniAppVirtual";
import { unknownErrorMessage } from "../../../../utils/unknownErrorMessage";
import { useDebouncedSearchQuery } from "../../search/useDebouncedSearchQuery";
import {
  type BlobInfoListState,
  INITIAL_BLOB_INFO_FETCH_STATE,
  reconcileBlobInfoListState,
  transitionBlobInfoFetch,
} from "./blobListFetchMachine";

export { type BlobInfoListState, reconcileBlobInfoListState };

// NUL separator: a query can never contain it, so the query and sort fields
// can never collide when building the virtual-window reset key.
const BLOB_BROWSER_RESET_KEY_SEPARATOR = "\u0000";

export function getBlobDisplayName(
  blob: Pick<BlobInfo, "name" | "blobId" | "storageKey">,
): string {
  return blob.name?.trim() || blob.blobId || blob.storageKey;
}

export function getBlobChangedAt(blob: BlobInfo): string | null {
  return blob.updatedAt ?? blob.createdAt;
}

// The list's view is a display preference of the blob list itself, kept apart
// from the Explorer item list's: the two surfaces are browsed differently.
const BLOB_LIST_ITEM_VIEW_STORAGE_KEY = "tearleads.blob-browser:item-view";

export function getNextBlobInfoSort(
  currentSort: BlobInfoSort,
  key: BlobInfoSortKey,
): BlobInfoSort {
  if (currentSort.key === key) {
    return {
      direction: currentSort.direction === "asc" ? "desc" : "asc",
      key,
    };
  }

  return {
    direction: key === "mimeType" ? "asc" : "desc",
    key,
  };
}

export function getContainerNameById(
  nodes: ReadonlyArray<ContainerNode>,
): ReadonlyMap<string, string> {
  return new Map(nodes.map((node) => [node.id, node.name]));
}

// Use storageKey as the stable UI identity when unique in the current page so a
// pending blob row/tile does not unmount and flash its thumbnail or drop focus
// when sync assigns its blobId (changing blob.key from `storage:<storageKey>`
// to `blob:<blobId>`). Fall back to `blob.key` if two rows share a storageKey.
export function createBlobRowKeyResolver(
  rows: ReadonlyArray<BlobInfo>,
): (blob: BlobInfo) => string {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.storageKey, (counts.get(row.storageKey) ?? 0) + 1);
  }
  return (blob) =>
    counts.get(blob.storageKey) === 1 ? `storage:${blob.storageKey}` : blob.key;
}

function useBlobInfoList(params: {
  limit: number;
  loadBlobInfo: (query?: BlobInfoInput | undefined) => Promise<BlobInfoList>;
  offset: number;
  query: string;
  sort: BlobInfoSort;
}) {
  const { limit, loadBlobInfo, offset, query } = params;
  const sortKey = params.sort.key;
  const sortDirection = params.sort.direction;
  const [state, dispatch] = useReducer(
    transitionBlobInfoFetch,
    INITIAL_BLOB_INFO_FETCH_STATE,
  );
  const requestKey = [
    query,
    sortKey,
    sortDirection,
    String(offset),
    String(limit),
  ].join(BLOB_BROWSER_RESET_KEY_SEPARATOR);

  useEffect(() => {
    let cancelled = false;
    dispatch({ requestKey, type: "start" });

    void loadBlobInfo({
      limit,
      offset,
      query,
      sort: { direction: sortDirection, key: sortKey },
    })
      .then((result) => {
        if (!cancelled) {
          dispatch({
            offset,
            requestKey,
            rows: result.rows,
            totalCount: result.totalCount,
            type: "settled",
          });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          dispatch({
            error: unknownErrorMessage(error),
            offset,
            type: "failed",
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [limit, loadBlobInfo, offset, query, requestKey, sortDirection, sortKey]);

  return state.list;
}

// The list's view, the pitch that view draws at, and the window of blobs the
// scroll frame asks for at that pitch.
function useBlobListWindow(params: { query: string; sort: BlobInfoSort }) {
  const { sort } = params;
  const itemView = useMiniAppItemView(BLOB_LIST_ITEM_VIEW_STORAGE_KEY);
  const { view } = itemView;
  // Between the two row views the window keeps the top row in place (the
  // pitch change rescales the offset). The grid counts lines of several blobs
  // each, so a switch to or from it starts again at the top.
  const resetKey = [
    params.query,
    sort.key,
    sort.direction,
    view === "grid" ? "grid" : "rows",
  ].join(BLOB_BROWSER_RESET_KEY_SEPARATOR);
  // The frame width arrives a render late (it is measured after mount), so the
  // first paint is single-line and the fold follows. That ordering is
  // deliberate: the pitch feeds the window math, so guessing narrow before
  // measuring would fetch against a pitch the DOM does not have.
  const [narrowFrame, setNarrowFrame] = useState(false);
  const { compact, rowHeight } = useMiniAppItemViewLayout(narrowFrame, view);
  const lineWindow = useMiniAppVirtualWindow({ resetKey, rowHeight });
  const { frameRef, frameWidth } = lineWindow;
  // A table line holds one blob; a grid line holds as many tiles as the
  // measured frame fits, and the window fetches whole lines of them.
  const columns = view === "grid" ? getMiniAppItemGridColumns(frameWidth) : 1;
  const { limit, offset } = getMiniAppItemGridItemWindow({
    columns,
    limit: lineWindow.limit,
    offset: lineWindow.offset,
  });

  useEffect(() => {
    setNarrowFrame((current) => shouldFoldCompactRows(frameWidth, current));
  }, [frameWidth]);

  return {
    columns,
    compact,
    frame: lineWindow.frame,
    frameRef,
    itemView,
    limit,
    offset,
    resetKey,
    rowHeight,
  };
}

/**
 * The blobs a search finds, in the chosen order. The list keeps its own search
 * and order while `linkQuery`, a search on a link's behalf, stands in for it.
 */
export function useBlobList(params: {
  linkQuery?: string | null | undefined;
  loadBlobInfo: (query?: BlobInfoInput | undefined) => Promise<BlobInfoList>;
}) {
  const { linkQuery = null } = params;
  const search = useDebouncedSearchQuery("");
  const [sort, setSort] = useState<BlobInfoSort>({
    direction: "desc",
    key: "updated",
  });
  const settledQuery = linkQuery ?? search.effectiveQuery;
  const { limit, offset, ...list } = useBlobListWindow({
    query: settledQuery,
    sort,
  });
  const blobInfo = useBlobInfoList({
    limit,
    loadBlobInfo: params.loadBlobInfo,
    offset,
    query: settledQuery,
    sort,
  });
  const isWindowPending = blobInfo.offset !== offset;
  const isResettingWindow = isWindowPending && offset === 0;
  const { setImmediateQuery, setQuery } = search;
  // Typed over a link's search, a query runs at once: waiting would run the
  // list's own search in between.
  const handleQueryChange = linkQuery === null ? setQuery : setImmediateQuery;
  const handleSort = useCallback((key: BlobInfoSortKey) => {
    setSort((currentSort) => getNextBlobInfoSort(currentSort, key));
  }, []);

  return {
    ...list,
    blobInfo,
    handleQueryChange,
    handleSort,
    isWindowPending,
    query: linkQuery ?? search.query,
    rowOffset: isResettingWindow ? 0 : blobInfo.offset,
    rows: isResettingWindow ? [] : blobInfo.rows,
    sort,
  };
}
