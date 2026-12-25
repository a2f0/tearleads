import type {
  BlobInfo,
  BlobStore,
  ContainerDocumentObjectSyncState,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useMemo } from "react";
import { MiniAppPanel } from "../../../../components/mini-app/MiniAppLayout";
import { useMiniAppDetailBackAction } from "../../../../components/mini-app/useMiniAppDetailBackAction";
import type { ExplorerBlobInfoLoader } from "../../../../stores/explorer/blobInfo";
import type { BlobPickTarget } from "../../../shared/blob-pick/BlobPickProvider";
import {
  BlobListScreen,
  BlobPickSurface,
} from "../../../shared/blob-pick/blob-list/BlobListScreen";
import {
  type BlobBrowserRoute,
  getContainerNameById,
  useBlobBrowserData,
} from "../../../shared/blob-pick/blob-list/blobListState";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerSyncStateBadge } from "../../shared/ExplorerSyncStateBadge";
import {
  BlobBrowserRowContextMenu,
  BlobDetail,
} from "./ExplorerBlobBrowserSections";
import { useBlobBrowserContextMenu } from "./useBlobBrowserContextMenu";

// The Explorer shows a per-blob sync badge in the list's sync column; the shared
// table computes the sync state and defers this host-specific rendering.
function renderExplorerSyncCell(
  syncState: ContainerDocumentObjectSyncState,
  isOnline: boolean,
) {
  return <ExplorerSyncStateBadge online={isOnline} syncState={syncState} />;
}

interface ExplorerBlobBrowserPanelProps {
  blobStore: BlobStore;
  loadBlobInfo: ExplorerBlobInfoLoader;
  nodes: ReadonlyArray<ContainerNode>;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  online: boolean;
  organizationNamesById?: ReadonlyMap<string, string> | undefined;
  // When set, the panel runs in pick mode: rows resolve the pick (instead of
  // opening blob detail) and only blobs the slot accepts are selectable.
  pickTarget?: BlobPickTarget | null | undefined;
  onCancelBlobPick: () => void;
  onPickBlob?: ((blob: BlobInfo) => void) | undefined;
  route: BlobBrowserRoute;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
}

// Whether the route opens the list itself. A deep link to one blob shows the
// list only until that blob loads.
function isListRoute(route: BlobBrowserRoute): boolean {
  return route.blobId === null && route.storageKey === null;
}

// Back from a blob opened in the list returns to the list.
function useListDetailBackAction(
  isListDetail: boolean,
  handleBackToList: () => void,
): void {
  const backAction = useMemo(
    () =>
      isListDetail
        ? {
            label: EXPLORER_LABELS.blobBrowserBackAction,
            onBack: handleBackToList,
            // In windowed mode the route-level blob action remains registered
            // underneath this local drill-in action. Prefer this one first;
            // once it returns to the list, the route action returns to the
            // surface that originally opened the Blob Browser.
            priority: 200,
          }
        : null,
    [handleBackToList, isListDetail],
  );

  useMiniAppDetailBackAction(backAction);
}

// Browse mode: view blob metadata/preview, and right-click (or long-press) a row
// to download the blob's local bytes. Owns `useBlobBrowserData` so pick mode
// (which is entered from a document route and returns there on resolve/cancel)
// does not run a duplicate hidden blob-list query behind `BlobPickSurface`.
function BlobBrowserBrowseScreen(params: {
  blobStore: BlobStore;
  loadBlobInfo: ExplorerBlobInfoLoader;
  nodes: ReadonlyArray<ContainerNode>;
  online: boolean;
  organizationNamesById?: ReadonlyMap<string, string> | undefined;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  route: BlobBrowserRoute;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
}) {
  const data = useBlobBrowserData({
    loadBlobInfo: params.loadBlobInfo,
    route: params.route,
  });
  const containerNamesById = useMemo(
    () => getContainerNameById(params.nodes),
    [params.nodes],
  );
  const {
    closeContextMenu,
    contextMenu,
    downloadBlob,
    downloadMessage,
    openContextMenu,
  } = useBlobBrowserContextMenu({
    blobStore: params.blobStore,
    query: data.query,
    selectedBlob: data.selectedBlob,
  });
  const isDetailScreen = data.selectedBlob !== null;
  useListDetailBackAction(data.isListDetail, data.handleBackToList);

  return (
    <>
      {isDetailScreen ? (
        <div className="explorer-blob-browser-screen">
          <BlobDetail
            blob={data.selectedBlob}
            blobStore={params.blobStore}
            containerNamesById={containerNamesById}
            downloadMessage={downloadMessage}
            onDownload={downloadBlob}
            openDocumentInfoRoute={params.openDocumentInfoRoute}
            previewRefreshTrigger={params.loadBlobInfo}
            selectDocumentProjection={params.selectDocumentProjection}
          />
        </div>
      ) : (
        <BlobListScreen
          autoFocusSearch={isListRoute(params.route)}
          bleed
          blobInfo={data.blobInfo}
          blobStore={params.blobStore}
          columns={data.columns}
          compact={data.compact}
          downloadMessage={downloadMessage}
          frame={data.frame}
          frameRef={data.frameRef}
          isWindowPending={data.isWindowPending}
          itemView={data.itemView}
          onQueryChange={data.handleQueryChange}
          onRowContextMenu={openContextMenu}
          onSelectBlob={data.handleSelectBlob}
          onSort={data.handleSort}
          online={params.online}
          organizationNamesById={params.organizationNamesById}
          query={data.query}
          renderSyncCell={renderExplorerSyncCell}
          resetKey={data.resetKey}
          rowHeight={data.rowHeight}
          rowOffset={data.rowOffset}
          rows={data.rows}
          sort={data.sort}
        />
      )}
      {contextMenu ? (
        <BlobBrowserRowContextMenu
          blob={contextMenu.id}
          onClose={closeContextMenu}
          onDownload={downloadBlob}
          position={contextMenu.position}
        />
      ) : null}
    </>
  );
}

export function ExplorerBlobBrowserPanel(
  params: ExplorerBlobBrowserPanelProps,
) {
  const pickBlob = params.onPickBlob;
  const onCancel = params.onCancelBlobPick;
  const pickBackAction = useMemo(
    () =>
      params.pickTarget && pickBlob
        ? {
            label: EXPLORER_LABELS.blobBrowserBackAction,
            onBack: onCancel,
            // Pick state is internal rather than history-backed. Its Back must
            // cancel and clear that state before the route-level action runs.
            priority: 200,
          }
        : null,
    [onCancel, params.pickTarget, pickBlob],
  );

  useMiniAppDetailBackAction(pickBackAction);

  return (
    <MiniAppPanel
      className="explorer-detail explorer-detail--blob-browser"
      key={`${params.route.blobId ?? ""}:${params.route.storageKey ?? ""}`}
    >
      {params.pickTarget && pickBlob ? (
        <BlobPickSurface
          bleed
          blobStore={params.blobStore}
          loadBlobInfo={params.loadBlobInfo}
          onCancel={onCancel}
          online={params.online}
          onPickBlob={pickBlob}
          organizationNamesById={params.organizationNamesById}
          renderSyncCell={renderExplorerSyncCell}
          slotAccept={params.pickTarget.slotAccept}
          slotLabel={params.pickTarget.slotLabel}
        />
      ) : (
        <BlobBrowserBrowseScreen
          blobStore={params.blobStore}
          loadBlobInfo={params.loadBlobInfo}
          nodes={params.nodes}
          online={params.online}
          openDocumentInfoRoute={params.openDocumentInfoRoute}
          organizationNamesById={params.organizationNamesById}
          route={params.route}
          selectDocumentProjection={params.selectDocumentProjection}
        />
      )}
    </MiniAppPanel>
  );
}
