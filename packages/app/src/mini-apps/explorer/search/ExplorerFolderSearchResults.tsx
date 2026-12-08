import type {
  DocumentSearchDocumentRow,
  DocumentSearchResultRow,
  DocumentSearchScope,
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { useContextMenuState } from "@tearleads/windowing";
import { useCallback, useMemo, useState } from "react";
import { MiniAppStatePanel } from "../../../components/mini-app/MiniAppLayout";
import type { DocumentAvatarSource } from "../../../document-types/shared/avatar/documentAvatarSource";
import { useDocumentRowAvatarUrls } from "../../shared/explorer-items/documentAvatar";
import { SearchContextMenu } from "../../shared/search/SearchContextMenu";
import {
  SEARCH_EMPTY_ICON,
  SearchResultsBody,
} from "../../shared/search/SearchResultsBody";
import { SearchErrorBanners } from "../../shared/search/SearchStatusBanners";
import {
  DEFAULT_SEARCH_SORT,
  getNextSearchSort,
  getSearchResultRowKey,
  isDocumentSearchRow,
  readDisplayedSearchResults,
} from "../../shared/search/searchQueryMachine";
import { useDocumentSearchQuery } from "../../shared/search/useDocumentSearchQuery";
import { useSearchIndexBackfill } from "../../shared/search/useSearchIndexBackfill";
import { useSearchResultsViewport } from "../../shared/search/useSearchResultsViewport";
import { useVisibleSearchFolders } from "../../shared/search/useVisibleSearchFolders";
import { useExplorerItemView } from "../detail/item-views/explorerItemViewContext";
import { EXPLORER_LABELS } from "../labels";

interface ExplorerFolderSearchResultsProps {
  readonly containerId: string;
  readonly documentAvatarSource: DocumentAvatarSource | null;
  readonly onFocusSearch?: (() => boolean) | undefined;
  readonly online: boolean;
  readonly openContainer: (containerId: string) => void;
  readonly openDocument: (localId: string, containerId: string) => void;
  /** The folder header's query, already debounced and never empty. */
  readonly query: string;
  readonly visibleSystemSlots: ReadonlySet<ContainerSystemSlot>;
}

// Search the open folder and everything under it, the scope Explorer's
// toolbar used to hand to the Search app, drawn in the folder's item view.
function useExplorerFolderSearch(params: {
  readonly containerId: string;
  readonly query: string;
  readonly visibleSystemSlots: ReadonlySet<ContainerSystemSlot>;
}) {
  const { containerId, query } = params;
  // The slots Explorer lists, built-in containers included, already resolved,
  // so the first search inside one of them can see it.
  const folders = useVisibleSearchFolders({
    visibleSystemSlots: params.visibleSystemSlots,
  });
  const view = useExplorerItemView();
  const [sort, setSort] = useState<DocumentSearchSort>(DEFAULT_SEARCH_SORT);
  const { backfillState, progressRefreshRevision, refreshRevision } =
    useSearchIndexBackfill();
  const searchScope = useMemo<DocumentSearchScope>(
    () => ({
      containerId,
      includeSubfolders: true,
      kind: "folder",
      trashContainerIds: folders.trashContainerIds,
    }),
    [containerId, folders.trashContainerIds],
  );
  const viewport = useSearchResultsViewport({
    resetKey: [query.trim(), containerId, sort.key, sort.direction].join(":"),
    view,
  });
  const queryState = useDocumentSearchQuery({
    containersReady: folders.containersReady,
    currentOrganizationId: folders.currentOrganizationId,
    documentKindsFilterList: undefined,
    effectiveQuery: query,
    limit: viewport.itemRange.limit,
    offset: viewport.itemRange.offset,
    progressRefreshRevision,
    refreshRevision,
    searchScope,
    sort,
    visibleForeignSystemContainerNames:
      folders.visibleForeignSystemContainerNames,
    visibleSystemSlots: folders.visibleSystemSlotList,
  });
  const toggleSort = useCallback((key: DocumentSearchSortKey) => {
    setSort((current) => getNextSearchSort(current, key));
  }, []);

  return {
    backfillState,
    nodesById: folders.nodesById,
    queryState,
    sort,
    toggleSort,
    viewport,
  };
}

/**
 * The matches for the folder header's search, in place of the folder's item
 * list. Opening a match stays in Explorer: a document opens in this pane and
 * its containing folder opens in the tree.
 */
export function ExplorerFolderSearchResults(
  props: ExplorerFolderSearchResultsProps,
) {
  const search = useExplorerFolderSearch(props);
  const results = readDisplayedSearchResults(search.queryState);
  const documentRows = useMemo(
    () => results.rows.filter(isDocumentSearchRow),
    [results.rows],
  );
  const avatarUrlByLocalId = useDocumentRowAvatarUrls(
    props.documentAvatarSource,
    documentRows,
  );
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<DocumentSearchResultRow>();
  const contextRow = contextMenu?.id ?? null;
  const { openDocument: openDocumentById } = props;
  const openDocument = useCallback(
    (row: DocumentSearchDocumentRow) => {
      openDocumentById(row.localId, row.containerId);
    },
    [openDocumentById],
  );

  return (
    <>
      <SearchErrorBanners
        backfillState={search.backfillState}
        queryState={search.queryState}
      />
      <SearchResultsBody
        avatarUrlByLocalId={avatarUrlByLocalId}
        backfillState={search.backfillState}
        contextRowKey={contextRow ? getSearchResultRowKey(contextRow) : null}
        hasQuery={props.query.trim().length > 0}
        isSearching={search.queryState.status === "searching"}
        noMatchesDescription={EXPLORER_LABELS.folderSearchNoMatchesDescription}
        nodesById={search.nodesById}
        onFocusSearch={props.onFocusSearch}
        onOpenContainer={props.openContainer}
        onOpenDocument={openDocument}
        onRowContextMenu={openContextMenu}
        onSort={search.toggleSort}
        online={props.online}
        prompt={
          // Until the first matches settle the pane says so, rather than
          // standing blank; a failed search leaves only its error banner.
          search.queryState.status === "error" ? null : (
            <MiniAppStatePanel
              busy
              icon={SEARCH_EMPTY_ICON}
              showSpinner={false}
              title={EXPLORER_LABELS.folderSearchSearchingTitle}
            />
          )
        }
        results={results}
        sort={search.sort}
        viewport={search.viewport}
      />
      {contextMenu && contextRow ? (
        <SearchContextMenu
          onClose={closeContextMenu}
          onOpenContainingFolder={props.openContainer}
          onOpenDocument={openDocument}
          openDocumentLabel={EXPLORER_LABELS.folderSearchOpenAction}
          position={contextMenu.position}
          row={contextRow}
        />
      ) : null}
    </>
  );
}
