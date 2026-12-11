import type {
  ContainerDocumentQueries,
  ContainerItemRow,
  ContainerItemSort,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useLongPress } from "@tearleads/windowing";
import { type MouseEvent, useCallback, useEffect, useState } from "react";
import { WarningCircleIcon } from "../../../../components/icons/themedIcons";
import {
  getMiniAppItemGridColumns,
  getMiniAppItemGridItemWindow,
} from "../../../../components/mini-app/item-view/MiniAppItemGrid";
import { useMiniAppItemViewLayout } from "../../../../components/mini-app/item-view/useMiniAppItemViewLayout";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppHeader,
  MiniAppHeaderCopy,
  MiniAppPanel,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppRowActionsButton,
  shouldFoldCompactRows,
} from "../../../../components/mini-app/MiniAppTable";
import { useMiniAppVirtualWindow } from "../../../../components/mini-app/virtual/MiniAppVirtual";
import { ObjectSecurityIncidentBanner } from "../../../../components/security-incidents/ObjectSecurityIncidentBanner";
import type { DocumentAvatarSource } from "../../../../document-types/shared/avatar/documentAvatarSource";
import { isExplorerOrphanedDocumentsId } from "../../../../stores/explorer/orphanedDocuments";
import { isAttentionSyncStatus } from "../../../shared/explorer-items/ObjectSyncStateBadge";
import { SearchQueryInput } from "../../../shared/search/SearchQueryInput";
import { useOpenSearchFocus } from "../../../shared/search/useOpenSearchFocus";
import type { ExplorerContextMenuTarget } from "../../context-menu/ExplorerContextMenu";
import { useExplorerContainerFileDropTarget } from "../../hooks/useExplorerContainerFileDropTarget";
import type { ExplorerUploadManager } from "../../hooks/useExplorerUploadManager";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerFolderSearchResults } from "../../search/ExplorerFolderSearchResults";
import {
  type ExplorerFolderHeaderSearch,
  useExplorerFolderHeaderSearch,
} from "../../search/useExplorerFolderHeaderSearch";
import { ExplorerContainerIcon } from "../../shared/ExplorerContainerIcon";
import { ExplorerSyncStateBadge } from "../../shared/ExplorerSyncStateBadge";
import { useExplorerItemAvatarUrls } from "../../shared/explorerDocumentAvatar";
import { ExplorerContainerItemGrid } from "../item-views/ExplorerContainerItemGrid";
import { useExplorerItemView } from "../item-views/explorerItemViewContext";
import { ExplorerRecoveryFolders } from "../recovery/ExplorerRecoveryFolders";
import { ExplorerContainerItemTable } from "./ExplorerContainerItemTable";
import {
  getNextExplorerItemSort,
  useExplorerContainerItemWindow,
} from "./explorerContainerItemWindow";
import { useExplorerColumnVisibility } from "./useExplorerColumnVisibility";
import "./ExplorerContainerDetail.css";
import "../ExplorerDetailHeaderIdentity.css";

export { getNextExplorerItemSort } from "./explorerContainerItemWindow";

function getExplorerContainerEmptyLabel(recoveryCollection: boolean): string {
  return recoveryCollection
    ? EXPLORER_LABELS.orphanedDocumentsEmpty
    : EXPLORER_LABELS.itemTableEmpty;
}

function ExplorerContainerDetailHeader(params: {
  online: boolean;
  onContainerContextMenu: (
    event: MouseEvent<HTMLElement>,
    containerId: string,
  ) => void;
  search: ExplorerFolderHeaderSearch;
  selectedNode: ContainerNode;
  recoveryCollection: boolean;
  showHeaderSyncIndicator: boolean;
}) {
  const { online, recoveryCollection, selectedNode, showHeaderSyncIndicator } =
    params;
  const longPress = useLongPress(!recoveryCollection);
  const openContextMenu = recoveryCollection
    ? undefined
    : (event: MouseEvent<HTMLElement>) => {
        params.onContainerContextMenu(event, selectedNode.id);
      };
  // The current folder has no row in its own listing. Its header opens the same
  // menu as the sidebar row, including for root folders.
  const actionsLabel = `${EXPLORER_LABELS.containerHeaderActionsLabel}: ${selectedNode.name}`;

  return (
    <MiniAppHeader>
      <section
        {...longPress}
        aria-label={selectedNode.name}
        className="explorer-detail-header-identity"
        data-context-menu={!recoveryCollection}
        onContextMenu={openContextMenu}
      >
        {recoveryCollection ? (
          <WarningCircleIcon
            aria-hidden="true"
            className="explorer-detail-header-icon explorer-recovery-icon"
            focusable="false"
            size={20}
            weight="fill"
          />
        ) : (
          <ExplorerContainerIcon
            className="explorer-detail-header-icon"
            icon={selectedNode.icon}
            isOpen
          />
        )}
        <MiniAppHeaderCopy>
          <strong>{selectedNode.name}</strong>
          <span>
            {recoveryCollection
              ? EXPLORER_LABELS.orphanedDocumentsType
              : EXPLORER_LABELS.folderType}
          </span>
        </MiniAppHeaderCopy>
      </section>
      {/* Group the trailing controls: the header spreads its children apart, so
          a bare third child would strand the sync badge in the middle. The
          search box sits beside the folder menu it shares this row with. */}
      {recoveryCollection ? null : (
        <MiniAppActions className="explorer-detail-header-actions">
          {showHeaderSyncIndicator ||
          isAttentionSyncStatus(selectedNode.syncState.status) ? (
            <ExplorerSyncStateBadge
              online={online}
              syncState={selectedNode.syncState}
            />
          ) : null}
          <SearchQueryInput
            ariaLabel={EXPLORER_LABELS.folderSearchInputLabel}
            className="explorer-folder-search"
            inputRef={params.search.inputRef}
            onChangeQuery={params.search.onChangeQuery}
            onFocusResults={params.search.onFocusResults}
            placeholder={EXPLORER_LABELS.folderSearchInputPlaceholder}
            query={params.search.query}
          />
          <MiniAppRowActionsButton
            aria-label={actionsLabel}
            onClick={openContextMenu}
            title={actionsLabel}
          />
        </MiniAppActions>
      )}
    </MiniAppHeader>
  );
}

interface ExplorerContainerDetailProps {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  containerNodes: ReadonlyArray<ContainerNode>;
  contextTarget: ExplorerContextMenuTarget | null;
  currentOrganizationId: string | null | undefined;
  currentSigningFingerprint: string | null | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentUserId: string | null | undefined;
  // Reads listed documents' avatars; with none, avatar kinds show only their
  // fallback glyph.
  documentAvatarSource: DocumentAvatarSource | null;
  documentListRevision: number;
  onRecoveryChanged: () => void;
  documentQueries: ContainerDocumentQueries;
  hasDetachedRecoveryItems?: boolean | undefined;
  organizationNamesById?: ReadonlyMap<string, string> | undefined;
  uploadManager: ExplorerUploadManager;
  online: boolean;
  listAutoFocusOriginFocus?: Element | null | undefined;
  onAutoFocusListConsumed?: (() => void) | undefined;
  onAutoFocusSearchConsumed?: (() => void) | undefined;
  onContainerContextMenu: (
    event: MouseEvent<HTMLElement>,
    containerId: string,
  ) => void;
  onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  onOpenContainer?: ((containerId: string) => void) | undefined;
  onRequestDocumentFind?:
    | ((localId: string, query: string) => void)
    | undefined;
  // The element that held focus when Explorer opened.
  openingFocus?: Element | null | undefined;
  refreshError: string | null;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
  selectedNode: ContainerNode;
  setSelectedId: (id: string | null) => void;
  shouldAutoFocusList?: boolean | undefined;
  // Explorer just opened on this folder: focus its search box once, then
  // report the request spent through `onAutoFocusSearchConsumed`.
  shouldAutoFocusSearch?: boolean | undefined;
  showHeaderSyncIndicator: boolean;
  visibleSystemSlots: ReadonlySet<NonNullable<ContainerNode["systemSlot"]>>;
}

function useExplorerContainerItems(
  params: Pick<
    ExplorerContainerDetailProps,
    | "accessibleOrganizationIds"
    | "containerNodes"
    | "currentOrganizationId"
    | "documentListRevision"
    | "documentQueries"
    | "selectedNode"
    | "visibleSystemSlots"
  >,
) {
  const [sort, setSort] = useState<ContainerItemSort>({
    direction: "asc",
    key: "name",
  });
  const view = useExplorerItemView();
  // Between the two row views the window keeps the top row in place (the
  // pitch change rescales the offset). The grid counts lines of several items
  // each, so a switch to or from it starts again at the top.
  const resetKey = [
    params.selectedNode.id,
    sort.key,
    sort.direction,
    view === "grid" ? "grid" : "rows",
  ].join(":");
  // This pane owns the scroll frame, so it is the only place that can measure
  // it — the pitch is then handed to the item table as a prop rather than
  // re-derived there, because two derivations that disagree would leave the
  // requested and served offsets apart and blank the list.
  //
  // The measured width only ever crosses a threshold, never feeds the pitch
  // continuously, so a drag re-issues the window query at most once per fold
  // rather than once per pixel.
  const [narrowFrame, setNarrowFrame] = useState(false);
  const { compact, rowHeight } = useMiniAppItemViewLayout(narrowFrame, view);
  const { frame, frameRef, frameWidth, limit, offset } =
    useMiniAppVirtualWindow({
      resetKey,
      rowHeight,
    });
  // A table line holds one item; a grid line holds as many tiles as the
  // measured frame fits, and the window fetches whole lines of them.
  const columns = view === "grid" ? getMiniAppItemGridColumns(frameWidth) : 1;
  const itemRange = getMiniAppItemGridItemWindow({ columns, limit, offset });

  useEffect(() => {
    setNarrowFrame((current) => shouldFoldCompactRows(frameWidth, current));
  }, [frameWidth]);
  // The served rows stay on screen at the offset they were fetched for while the
  // next scroll window loads, so a scroll that crosses a row boundary moves
  // them rather than blanking the list until the query lands. Blanking unmounted
  // every row on each boundary: the list flashed empty and the row under a
  // trackpad pointer lost and regained its hover highlight as it scrolled.
  const itemWindow = useExplorerContainerItemWindow({
    ...params,
    enabled: true,
    limit: itemRange.limit,
    offset: itemRange.offset,
    sort,
  });
  const handleSort = useCallback((key: ContainerItemSort["key"]) => {
    setSort((currentSort) => getNextExplorerItemSort(currentSort, key));
  }, []);

  return {
    columns,
    compact,
    frame,
    frameRef,
    handleSort,
    itemWindow,
    resetKey,
    rowHeight,
    sort,
    view,
  };
}

function ExplorerContainerImportStatus({
  fileDropTarget,
}: {
  fileDropTarget: ReturnType<typeof useExplorerContainerFileDropTarget>;
}) {
  if (!fileDropTarget.importStatus) {
    return null;
  }

  return (
    <MiniAppStatus
      as="span"
      className="explorer-detail-import-status"
      tone={fileDropTarget.importStatusIsError ? "error" : "muted"}
    >
      {fileDropTarget.importStatus}
      {fileDropTarget.canCancelImport ? (
        <MiniAppButton onClick={fileDropTarget.cancelImport} variant="ghost">
          {EXPLORER_LABELS.fileImportCancelAction}
        </MiniAppButton>
      ) : null}
    </MiniAppStatus>
  );
}

// The table reports a failed window load in place of rows, so a failure while
// rows from an earlier window stay on screen would render nothing — and those
// rows can sit off-screen once the scroll has moved past them. Report it above
// the list instead, where it is visible at any scroll position.
function ExplorerContainerWindowError(params: {
  error: string | null;
  rowCount: number;
}) {
  if (!params.error || params.rowCount === 0) {
    return null;
  }

  return (
    <MiniAppStatus as="span" tone="error">
      {params.error}
    </MiniAppStatus>
  );
}

// The item list in the chosen view: the table draws both row sizes, the grid
// draws tiles. Both take the same window, handlers, and drop target.
function ExplorerContainerItemList(props: {
  columnVisibility: ReturnType<typeof useExplorerColumnVisibility>;
  fileDropTarget: ReturnType<typeof useExplorerContainerFileDropTarget>;
  items: ReturnType<typeof useExplorerContainerItems>;
  onFocusSearch?: (() => boolean) | undefined;
  params: ExplorerContainerDetailProps;
  recoveryCollection: boolean;
}) {
  const { fileDropTarget, items, params, recoveryCollection } = props;
  const avatarUrlByLocalId = useExplorerItemAvatarUrls(
    params.documentAvatarSource,
    items.itemWindow.rows,
  );
  const listProps = {
    avatarUrlByLocalId,
    contextTarget: params.contextTarget,
    currentSigningFingerprint: params.currentSigningFingerprint,
    currentSelfContactLocalId: params.currentSelfContactLocalId,
    currentUserId: params.currentUserId,
    dragActive: fileDropTarget.dragActive,
    dragDisabled: recoveryCollection,
    emptyLabel: getExplorerContainerEmptyLabel(recoveryCollection),
    error: items.itemWindow.error,
    frame: items.frame,
    frameRef: items.frameRef,
    handleDragEnter: fileDropTarget.handleDragEnter,
    handleDragLeave: fileDropTarget.handleDragLeave,
    handleDragOver: fileDropTarget.handleDragOver,
    handleDrop: fileDropTarget.handleDrop,
    isImporting: fileDropTarget.isImporting,
    isLoading: items.itemWindow.isLoading,
    listAutoFocusOriginFocus: params.listAutoFocusOriginFocus,
    onAutoFocusListConsumed: params.onAutoFocusListConsumed,
    onFocusSearch: props.onFocusSearch,
    onOpenContainer: params.onOpenContainer,
    online: params.online,
    onBlankContextMenu: recoveryCollection
      ? undefined
      : params.onContainerContextMenu,
    onItemContextMenu: params.onItemContextMenu,
    onSort: items.handleSort,
    resetKey: items.resetKey,
    rowHeight: items.rowHeight,
    rowOffset: items.itemWindow.offset,
    rows: items.itemWindow.rows,
    selectedNode: params.selectedNode,
    selectDocumentProjection: params.selectDocumentProjection,
    setSelectedId: params.setSelectedId,
    shouldAutoFocusList: params.shouldAutoFocusList,
    sort: items.sort,
    totalCount: items.itemWindow.totalCount,
  };

  return items.view === "grid" ? (
    <ExplorerContainerItemGrid {...listProps} columns={items.columns} />
  ) : (
    <ExplorerContainerItemTable
      {...listProps}
      compact={items.compact}
      hiddenColumns={props.columnVisibility.hiddenColumns}
      toggleColumn={props.columnVisibility.toggleColumn}
      view={items.view}
    />
  );
}

// The folder's file-drop handlers, as the item list spreads them on its frame.
function getFolderDropProps(
  fileDropTarget: ReturnType<typeof useExplorerContainerFileDropTarget>,
) {
  return {
    onDragEnter: fileDropTarget.handleDragEnter,
    onDragLeave: fileDropTarget.handleDragLeave,
    onDragOver: fileDropTarget.handleDragOver,
    onDrop: fileDropTarget.handleDrop,
  };
}

export function ExplorerContainerDetail(params: ExplorerContainerDetailProps) {
  const { online, uploadManager, selectedNode } = params;
  const recoveryCollection = isExplorerOrphanedDocumentsId(selectedNode.id);
  const items = useExplorerContainerItems(params);
  const { itemWindow } = items;
  const columnVisibility = useExplorerColumnVisibility();
  const fileDropTarget = useExplorerContainerFileDropTarget({
    selectedNode,
    uploadManager,
  });
  const search = useExplorerFolderHeaderSearch(selectedNode.id);
  useOpenSearchFocus(search.header.inputRef, {
    onConsumed: params.onAutoFocusSearchConsumed,
    openingFocus: params.openingFocus,
    requested: params.shouldAutoFocusSearch,
  });
  const searching = !recoveryCollection && search.effectiveQuery.length > 0;
  const { onOpenContainer, setSelectedId } = params;
  const openMatchFolder = (containerId: string) => {
    search.clear();
    onOpenContainer?.(containerId);
    setSelectedId(containerId);
  };

  return (
    <MiniAppPanel
      className="explorer-detail explorer-detail--container"
      key={selectedNode.id}
      ref={search.panelRef}
    >
      <ExplorerContainerDetailHeader
        online={online}
        onContainerContextMenu={params.onContainerContextMenu}
        recoveryCollection={recoveryCollection}
        search={search.header}
        selectedNode={selectedNode}
        showHeaderSyncIndicator={params.showHeaderSyncIndicator}
      />
      {params.refreshError ? (
        <MiniAppStatus as="span" tone="error">
          {params.refreshError}
        </MiniAppStatus>
      ) : null}
      <ObjectSecurityIncidentBanner
        objectId={selectedNode.id}
        objectKind="container"
      />
      {recoveryCollection ? (
        <ExplorerRecoveryFolders
          {...params}
          currentOrganizationId={params.currentOrganizationId ?? null}
          hasDetachedRecoveryItems={params.hasDetachedRecoveryItems}
        />
      ) : null}
      <ExplorerContainerImportStatus fileDropTarget={fileDropTarget} />
      {searching ? (
        // Files dropped on the matches still import into this folder, as
        // they would on its listing, rather than reaching the browser.
        <div
          className="explorer-folder-search-drop"
          {...getFolderDropProps(fileDropTarget)}
        >
          <ExplorerFolderSearchResults
            containerId={selectedNode.id}
            documentAvatarSource={params.documentAvatarSource}
            onFocusSearch={search.focusSearch}
            online={online}
            openContainer={openMatchFolder}
            openDocument={(documentId, containerId) => {
              params.onRequestDocumentFind?.(documentId, search.effectiveQuery);
              params.selectDocumentProjection(documentId, containerId);
            }}
            query={search.effectiveQuery}
            visibleSystemSlots={params.visibleSystemSlots}
          />
        </div>
      ) : (
        <>
          <ExplorerContainerWindowError
            error={itemWindow.error}
            rowCount={itemWindow.rows.length}
          />
          <ExplorerContainerItemList
            columnVisibility={columnVisibility}
            fileDropTarget={fileDropTarget}
            items={items}
            onFocusSearch={search.focusSearch}
            params={params}
            recoveryCollection={recoveryCollection}
          />
        </>
      )}
    </MiniAppPanel>
  );
}
