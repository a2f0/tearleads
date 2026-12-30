import type {
  BlobInfo,
  BlobStore,
  ContainerDocumentObjectSyncState,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useEffect, useMemo } from "react";
import { MiniAppPanel } from "../../../../components/mini-app/MiniAppLayout";
import { useMiniAppDetailBackAction } from "../../../../components/mini-app/useMiniAppDetailBackAction";
import type { ExplorerBlobInfoLoader } from "../../../../stores/explorer/blobInfo";
import type { BlobPickTarget } from "../../../shared/blob-pick/BlobPickProvider";
import {
  BlobListScreen,
  BlobPickSurface,
} from "../../../shared/blob-pick/blob-list/BlobListScreen";
import { getContainerNameById } from "../../../shared/blob-pick/blob-list/blobListState";
import type { ExplorerAttributionProfileHydrationRequester } from "../../hooks/explorerAttributionReadModel";
import { EXPLORER_LABELS } from "../../labels";
import type { OpenExplorerBlobRoute } from "../../routes";
import { ExplorerSyncStateBadge } from "../../shared/ExplorerSyncStateBadge";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import {
  BlobBrowserRowContextMenu,
  BlobDetail,
} from "./ExplorerBlobBrowserSections";
import { useBlobBrowserContextMenu } from "./useBlobBrowserContextMenu";
import {
  type BlobBrowserRoute,
  isBlobListRoute,
  useBlobBrowserData,
} from "./useBlobBrowserData";

// The Explorer shows a per-blob sync badge in the list's sync column; the shared
// table computes the sync state and defers this host-specific rendering.
function renderExplorerSyncCell(
  syncState: ContainerDocumentObjectSyncState,
  isOnline: boolean,
) {
  return <ExplorerSyncStateBadge online={isOnline} syncState={syncState} />;
}

interface ExplorerBlobBrowserPanelProps {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  blobStore: BlobStore;
  loadBlobInfo: ExplorerBlobInfoLoader;
  nodes: ReadonlyArray<ContainerNode>;
  openBlobBrowserRoute: OpenExplorerBlobRoute;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  online: boolean;
  organizationNamesById?: ReadonlyMap<string, string> | undefined;
  // When set, the panel runs in pick mode: rows resolve the pick (instead of
  // opening blob detail) and only blobs the slot accepts are selectable.
  pickTarget?: BlobPickTarget | null | undefined;
  onCancelBlobPick: () => void;
  onPickBlob?: ((blob: BlobInfo) => void) | undefined;
  requestAttributionProfileHydration?:
    | ExplorerAttributionProfileHydrationRequester
    | undefined;
  route: BlobBrowserRoute;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
}

function collectBlobAttributionUserIds(blob: BlobInfo): string[] {
  const ids = new Set<string>();
  if (blob.uploaderUserId) ids.add(blob.uploaderUserId);
  for (const ev of blob.attributionEvents ?? []) {
    ids.add(ev.binderUserId);
    if (ev.uploaderUserId) ids.add(ev.uploaderUserId);
  }
  return [...ids];
}

function useBlobAttributionProfileHydration(
  openBlob: BlobInfo | null,
  requestHydration?: ExplorerAttributionProfileHydrationRequester | undefined,
) {
  useEffect(() => {
    if (!requestHydration || !openBlob) return;
    const contributorUserIds = collectBlobAttributionUserIds(openBlob);
    if (contributorUserIds.length === 0) return;
    requestHydration({
      contributorUserIds,
      documentId: openBlob.blobId ?? openBlob.storageKey,
    });
  }, [openBlob, requestHydration]);
}

// Browse mode: view blob metadata/preview, and right-click (or long-press) a row
// to download the blob's local bytes. Owns `useBlobBrowserData` so pick mode
// (which is entered from a document route and returns there on resolve/cancel)
// does not run a duplicate hidden blob-list query behind `BlobPickSurface`.
function BlobBrowserBrowseScreen(params: {
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  blobStore: BlobStore;
  loadBlobInfo: ExplorerBlobInfoLoader;
  nodes: ReadonlyArray<ContainerNode>;
  online: boolean;
  openBlobBrowserRoute: OpenExplorerBlobRoute;
  organizationNamesById?: ReadonlyMap<string, string> | undefined;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  requestAttributionProfileHydration?:
    | ExplorerAttributionProfileHydrationRequester
    | undefined;
  route: BlobBrowserRoute;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
}) {
  const data = useBlobBrowserData({
    loadBlobInfo: params.loadBlobInfo,
    route: params.route,
    setRoute: params.openBlobBrowserRoute,
  });
  const { openBlob } = data;
  useBlobAttributionProfileHydration(
    openBlob,
    params.requestAttributionProfileHydration,
  );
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
    openBlob,
  });

  return (
    <>
      {openBlob ? (
        <div className="explorer-blob-browser-screen">
          <BlobDetail
            attributionUserLabelResolver={params.attributionUserLabelResolver}
            blob={openBlob}
            blobStore={params.blobStore}
            containerNamesById={containerNamesById}
            downloadMessage={downloadMessage}
            // Nothing open over one blob, such as a menu, is left over the next.
            key={`${params.route.blobId ?? ""}:${params.route.storageKey ?? ""}`}
            onDownload={downloadBlob}
            openDocumentInfoRoute={params.openDocumentInfoRoute}
            previewRefreshTrigger={params.loadBlobInfo}
            selectDocumentProjection={params.selectDocumentProjection}
          />
        </div>
      ) : (
        <BlobListScreen
          autoFocusSearch={isBlobListRoute(params.route)}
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
          onSelectBlob={data.handleOpenBlob}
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
    <MiniAppPanel className="explorer-detail explorer-detail--blob-browser">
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
          attributionUserLabelResolver={params.attributionUserLabelResolver}
          blobStore={params.blobStore}
          loadBlobInfo={params.loadBlobInfo}
          nodes={params.nodes}
          online={params.online}
          openBlobBrowserRoute={params.openBlobBrowserRoute}
          openDocumentInfoRoute={params.openDocumentInfoRoute}
          organizationNamesById={params.organizationNamesById}
          requestAttributionProfileHydration={
            params.requestAttributionProfileHydration
          }
          route={params.route}
          selectDocumentProjection={params.selectDocumentProjection}
        />
      )}
    </MiniAppPanel>
  );
}
