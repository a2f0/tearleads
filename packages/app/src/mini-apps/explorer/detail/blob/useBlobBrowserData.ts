import type { BlobInfo } from "@tearleads/client-sdk";
import { useCallback, useEffect, useState } from "react";
import type { ExplorerBlobInfoLoader } from "../../../../stores/explorer/blobInfo";
import { useBlobList } from "../../../shared/blob-pick/blob-list/blobListState";
import type { OpenExplorerBlobRoute } from "../../routes";

/**
 * The blob open in the list's place, by its id or storage key, or neither for
 * the list itself. The part of Explorer's blob-browser route read here.
 */
export interface BlobBrowserRoute {
  readonly blobId: string | null;
  readonly storageKey: string | null;
}

const BLOB_LIST_ROUTE: BlobBrowserRoute = { blobId: null, storageKey: null };

export function isBlobListRoute(route: BlobBrowserRoute): boolean {
  return route.blobId === null && route.storageKey === null;
}

function findOpenedBlobRow(
  rows: ReadonlyArray<BlobInfo>,
  opened: BlobInfo,
): BlobInfo | undefined {
  const exact = rows.find((blob) => blob.key === opened.key);
  if (exact || opened.blobId !== null) {
    return exact;
  }
  let storageMatch: BlobInfo | undefined;
  for (const row of rows) {
    if (row.storageKey !== opened.storageKey) {
      continue;
    }
    if (storageMatch !== undefined) {
      return undefined;
    }
    storageMatch = row;
  }
  return storageMatch;
}

function matchesRoute(blob: BlobInfo, route: BlobBrowserRoute): boolean {
  if (route.blobId && blob.blobId === route.blobId) {
    return true;
  }

  if (!route.storageKey) {
    return false;
  }

  return (
    blob.storageKey === route.storageKey ||
    blob.references.some(
      (reference) => reference.storageKey === route.storageKey,
    )
  );
}

/**
 * The blob list and the blob open in its place, which the route names. The
 * list keeps its search and order while a blob is open.
 */
export function useBlobBrowserData(params: {
  loadBlobInfo: ExplorerBlobInfoLoader;
  route: BlobBrowserRoute;
  setRoute: OpenExplorerBlobRoute;
}) {
  const { route, setRoute } = params;
  // The blob opened from the list. It is at hand before its row is, and stays
  // so when the list's page no longer holds it.
  const [visitedBlob, setVisitedBlob] = useState<BlobInfo | null>(null);
  const { blobId, storageKey } = route;
  // Once left it is read again, for the list may no longer keep it current.
  useEffect(
    () =>
      setVisitedBlob((visited) =>
        visited && matchesRoute(visited, { blobId, storageKey })
          ? visited
          : null,
      ),
    [blobId, storageKey],
  );
  const openedBlob =
    visitedBlob && matchesRoute(visitedBlob, route) ? visitedBlob : null;
  // A linked blob may be on any page of the list, so the list searches for it,
  // and shows that search until it is found.
  const { handleQueryChange, rows, ...list } = useBlobList({
    linkQuery: openedBlob ? null : (route.blobId ?? route.storageKey),
    loadBlobInfo: params.loadBlobInfo,
  });
  const openBlob = openedBlob
    ? (findOpenedBlobRow(rows, openedBlob) ?? openedBlob)
    : (rows.find((blob) => matchesRoute(blob, route)) ?? null);

  return {
    ...list,
    handleOpenBlob: useCallback(
      (blob: BlobInfo) => {
        setVisitedBlob(blob);
        setRoute(
          blob.blobId === null
            ? { blobId: null, storageKey: blob.storageKey }
            : { blobId: blob.blobId, storageKey: null },
        );
      },
      [setRoute],
    ),
    handleQueryChange: useCallback(
      (query: string) => {
        handleQueryChange(query);
        // Another search gives up on the link that this one was for.
        if (!isBlobListRoute(route)) {
          setRoute(BLOB_LIST_ROUTE, { replace: true });
        }
      },
      [handleQueryChange, route, setRoute],
    ),
    openBlob,
    rows,
  };
}
