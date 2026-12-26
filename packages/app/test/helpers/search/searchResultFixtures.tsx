import {
  type DocumentSearchContainerRow,
  type DocumentSearchDocumentRow,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { type ComponentProps, createRef } from "react";
import { SEARCH_LABELS } from "../../../src/mini-apps/search/labels";
import type { SearchContextMenu } from "../../../src/mini-apps/shared/search/SearchContextMenu";
import type { SearchResultGrid } from "../../../src/mini-apps/shared/search/SearchResultGrid";
import type { SearchResultTable } from "../../../src/mini-apps/shared/search/SearchResultTable";

const noop = () => undefined;

export function makeSearchDocumentRow(
  overrides?: Partial<DocumentSearchDocumentRow>,
): DocumentSearchDocumentRow {
  return {
    containerId: "folder-root",
    documentId: "remote-1",
    documentKind: "note",
    itemKind: "document",
    linkedContainerCount: 1,
    localId: "doc-1",
    matchSource: "word",
    snippet: null,
    syncState: syncedContainerDocumentObjectSyncState,
    title: "Sample Document",
    titleSegments: [{ highlighted: false, text: "Sample Document" }],
    updatedAt: "2026-02-01T12:00:00.000Z",
    ...overrides,
  };
}

export function makeSearchContainerRow(
  overrides?: Partial<DocumentSearchContainerRow>,
): DocumentSearchContainerRow {
  return {
    icon: null,
    id: "work-folder",
    itemKind: "container",
    matchSource: "word",
    parentId: "root-folder",
    syncState: syncedContainerDocumentObjectSyncState,
    title: "Work",
    titleSegments: [{ highlighted: true, text: "Work" }],
    updatedAt: "2026-02-01T10:00:00.000Z",
    ...overrides,
  };
}

export function makeSearchResultTableProps(
  overrides?: Partial<ComponentProps<typeof SearchResultTable>>,
): ComponentProps<typeof SearchResultTable> {
  return {
    avatarUrlByLocalId: {},
    compact: false,
    contextRowKey: null,
    frameRef: createRef<HTMLDivElement>(),
    isSearching: false,
    nodesById: new Map(),
    onOpenContainer: noop,
    onOpenDocument: noop,
    onRowContextMenu: noop,
    onSort: noop,
    online: true,
    rowHeight: 56,
    rowOffset: 0,
    rows: [],
    sort: { direction: "asc", key: "relevance" },
    totalCount: overrides?.rows?.length ?? 0,
    view: "rows",
    ...overrides,
  };
}

export function makeSearchResultGridProps(
  overrides?: Partial<ComponentProps<typeof SearchResultGrid>>,
): ComponentProps<typeof SearchResultGrid> {
  return {
    avatarUrlByLocalId: {},
    columns: 2,
    contextRowKey: null,
    frameRef: createRef<HTMLDivElement>(),
    isSearching: false,
    onOpenContainer: noop,
    onOpenDocument: noop,
    onRowContextMenu: noop,
    onSort: noop,
    rowHeight: 136,
    rowOffset: 0,
    rows: [],
    sort: { direction: "asc", key: "relevance" },
    totalCount: overrides?.rows?.length ?? 0,
    ...overrides,
  };
}

export function makeSearchContextMenuProps(
  overrides: Pick<ComponentProps<typeof SearchContextMenu>, "row"> &
    Partial<ComponentProps<typeof SearchContextMenu>>,
): ComponentProps<typeof SearchContextMenu> {
  return {
    onClose: noop,
    onOpenContainingFolder: noop,
    onOpenDocument: noop,
    onSearchInFolder: noop,
    openDocumentLabel: SEARCH_LABELS.openInExplorerAction,
    position: { x: 10, y: 20 },
    ...overrides,
  };
}
