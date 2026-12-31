import type {
  BlobInfo,
  BlobStore,
  ContainerDocumentQueries,
  ContainerItemRow,
  ContainerNode,
  ContainerShareAccessLevel,
  DocumentInfo,
  DocumentSummary,
  DomainScope,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { MouseEvent } from "react";
import { ContainerPrimaryDocumentField } from "../../../../document-types/container-views/ContainerPrimaryDocumentField";
import type { ExplorerBlobInfoLoader } from "../../../../stores/explorer/blobInfo";
import type { LoadContainerInfo } from "../../../../stores/explorer/containerInfo";
import type { SetExplorerDocumentIcon } from "../../../../stores/explorer/useSetExplorerDocumentIcon";
import type { BlobPickTarget } from "../../../shared/blob-pick/BlobPickProvider";
import type { ExplorerContextMenuTarget } from "../../context-menu/ExplorerContextMenu";
import type { ExplorerAttributionProfileHydrationRequester } from "../../hooks/explorerAttributionReadModel";
import type { ExplorerUploadManager } from "../../hooks/useExplorerUploadManager";
import type { OpenInlineDocument } from "../../hooks/useInlineDocumentAction";
import {
  canManageContainerIcon,
  canWriteContainerNode,
} from "../../model/containerRules";
import type { ExplorerRoute, OpenExplorerBlobRoute } from "../../routes";
import type { useExplorerDocumentFindHandoff } from "../../search/useExplorerDocumentFindHandoff";
import type { ExplorerFolderState } from "../../shared/ExplorerFolderStatus";
import type { MiniAppWindowPosition } from "../../types";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import { ExplorerContainerDetail } from "../container/ExplorerContainerDetail";
import { ExplorerContainerInfoPanel } from "../container/ExplorerContainerInfoPanel";
import { ExplorerDocumentDetail } from "../document/ExplorerDocumentDetail";
import type { ExplorerDocumentMenuOpener } from "../document/ExplorerDocumentHeader";
import {
  ExplorerDocumentRouteDetail,
  isExplorerDocumentViewRoute,
} from "../ExplorerDocumentRouteDetail";
import { ExplorerSectionsPanel } from "../ExplorerSectionsPanel";
import type { ExplorerDocumentVersionCopy } from "../history/useExplorerDocumentVersionCopy";
import type { ExplorerDocumentBannerControls } from "../recovery/ExplorerDocumentAttentionBanner";
import type { ExplorerRecoveryActions } from "../recovery/useExplorerRecoveryDocumentActions";
import type { ExplorerRefreshRunStatus } from "../sync/ExplorerSyncRefreshStatus";
import type { useExplorerDetailAutoFocus } from "../useExplorerDetailAutoFocus";
import { ExplorerFolderView } from "./ExplorerFolderView";

export interface ExplorerDetailPanelProps {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  activateLinkedContainer: (
    documentId: string,
    targetContainerId: string,
  ) => Promise<DocumentSummary | null>;
  attributionUserLabelResolver?:
    | ExplorerAttributionUserLabelResolver
    | undefined;
  bannerControls?: ExplorerDocumentBannerControls | undefined;
  blobStore: BlobStore;
  billingBlockedOrganizationId: string | null;
  billingBlockedOrganizationIds?: ReadonlySet<string> | undefined;
  canActivateLinkedContainer: boolean;
  canMutateDocumentLinks: boolean;
  canShareWithPeer: boolean;
  // The open row context menu's target, so the container listing can keep the
  // right-clicked row highlighted while the menu is open (it does not select).
  contextTarget: ExplorerContextMenuTarget | null;
  // True when the local SQLite database failed to start; gates the whole panel
  // on an explicit boot error + Retry instead of an endless "Loading...".
  currentOrganizationId: string | null | undefined;
  currentSigningFingerprint: string | null | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentUserId: string | null | undefined;
  documentListRevision: number;
  onRecoveryChanged: () => void;
  /** Whether the database is open, so the shared sync queues can be read. */
  dbReady: boolean;
  documentQueries: ContainerDocumentQueries;
  documentSummaries: ReadonlyArray<DocumentSummary>;
  domainScope: DomainScope;
  uploadManager: ExplorerUploadManager;
  initialEditingSelectedDocument: boolean;
  isAuthenticated: boolean;
  linkedContainerIdsByDocumentId: ReadonlyMap<string, ReadonlyArray<string>>;
  loadBlobInfo: ExplorerBlobInfoLoader;
  loadContainerInfo: LoadContainerInfo;
  loadDocumentInfo: (localId: string) => Promise<DocumentInfo>;
  loadDocumentSummary: (localId: string) => Promise<DocumentSummary | null>;
  logError: (message: string | Error, cause?: unknown) => void;
  nodes: ReadonlyArray<ContainerNode>;
  online: boolean;
  organizationNamesById: ReadonlyMap<string, string>;
  readModelProjection?: OrganizationDirectoryAndGroups | null | undefined;
  readModelRevision?: number | undefined;
  readModelScope?: object | null | undefined;
  requestAttributionProfileHydration: ExplorerAttributionProfileHydrationRequester;
  // Pick mode for the blob-browser route: set when "Choose Blob" on a document
  // routed here. onPickBlob resolves the pick; onCancelBlobPick abandons it.
  blobPickTarget: BlobPickTarget | null;
  onCancelBlobPick: () => void;
  onPickBlob: (blob: BlobInfo) => void;
  onContainerContextMenu: (
    event: MouseEvent<HTMLElement>,
    containerId: string,
  ) => void;
  onDocumentContextMenu: ExplorerDocumentMenuOpener;
  onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  onInitialEditingSelectedDocumentConsumed: (localId: string) => void;
  onOpenSyncLaneDetailRoute: (laneKey: string) => void;
  openSyncLanesRoute: () => void;
  onOpenGrant: (
    grant: {
      containerId: string;
      subjectId: string;
      subjectType: "group" | "user";
    },
    position?: MiniAppWindowPosition,
  ) => void;
  openInlineDocument: OpenInlineDocument;
  openBlobBrowserRoute: OpenExplorerBlobRoute;
  openContainerInfoRoute: (containerId: string) => void;
  openDocumentInfoRoute: (localId: string, containerId: string) => void;
  openIncomingRoute: () => void;
  openOutgoingRoute: () => void;
  openWriteQueueEntryRoute: (entryKey: string) => void;
  peerUserId: string | null;
  folderState: ExplorerFolderState;
  hasDetachedRecoveryItems?: boolean | undefined;
  recoveryActions?: ExplorerRecoveryActions | undefined;
  recoveryCount?: number | undefined;
  refreshError: string | null;
  /** Explorer's refresh run, for the diagnostics hub's Sync tab. */
  refreshRun?: ExplorerRefreshRunStatus | undefined;
  route: ExplorerRoute;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
  selectedDocument: DocumentSummary | undefined;
  selectedNode: ContainerNode | undefined;
  setContainerPrimaryDocument: (
    containerId: string,
    documentId: string | null,
  ) => Promise<ContainerNode | null>;
  setContainerIcon: (
    containerId: string,
    icon: string | null,
  ) => Promise<ContainerNode | null>;
  setDocumentIcon: SetExplorerDocumentIcon;
  setSelectedId: (id: string | null) => void;
  // Edit ranges are raw attribution trace data, so the Get Info section stays
  // behind the developer feature flag rather than shipping to every viewer.
  showDocumentEditRanges: boolean;
  // Per-object header sync indicator behind a developer flag.
  showHeaderSyncIndicator: boolean;
  showLinkedDocumentActivationControls: boolean;
  // Derived Trash slot for UI read-only gating (including shared foreign Trash).
  trashSystemSlot: ContainerSystemSlot | null;
  shareWithGroup: (
    containerId: string,
    groupId: string,
    accessLevel: ContainerShareAccessLevel,
    options: { expectedGroupName: string },
  ) => Promise<boolean>;
  shareWithUser: (
    containerId: string,
    userId: string,
    accessLevel: ContainerShareAccessLevel,
  ) => Promise<boolean>;
  unlinkDocument: (
    documentId: string,
    removedContainerId: string,
  ) => Promise<DocumentSummary | null>;
  versionCopy: ExplorerDocumentVersionCopy;
  visibleSystemSlots: ReadonlySet<NonNullable<ContainerNode["systemSlot"]>>;
}

export type ExplorerDetailRouteViewParams = ExplorerDetailPanelProps &
  ReturnType<typeof useExplorerDetailAutoFocus> &
  ReturnType<typeof useExplorerDocumentFindHandoff> & {
    isContainerReadOnly: (containerId: string | null | undefined) => boolean;
  };

export type ExplorerSectionsRoute = Extract<
  ExplorerRoute,
  {
    view:
      | "sync-lanes"
      | "sync-lane-detail"
      | "blob-browser"
      | "outgoing"
      | "write-queue-entry"
      | "incoming";
  }
>;

export function isExplorerSectionsRoute(
  route: ExplorerRoute,
): route is ExplorerSectionsRoute {
  return (
    route.view === "sync-lanes" ||
    route.view === "sync-lane-detail" ||
    route.view === "blob-browser" ||
    route.view === "outgoing" ||
    route.view === "write-queue-entry" ||
    route.view === "incoming"
  );
}

export function renderExplorerSectionsDetail(
  params: ExplorerDetailRouteViewParams,
  route: ExplorerSectionsRoute,
) {
  return (
    <ExplorerSectionsPanel
      attributionUserLabelResolver={params.attributionUserLabelResolver}
      blobPickTarget={params.blobPickTarget}
      blobStore={params.blobStore}
      billingBlockedOrganizationId={params.billingBlockedOrganizationId}
      billingBlockedOrganizationIds={params.billingBlockedOrganizationIds}
      dbReady={params.dbReady}
      domainScope={params.domainScope}
      documentQueries={params.documentQueries}
      isAuthenticated={params.isAuthenticated}
      loadBlobInfo={params.loadBlobInfo}
      nodes={params.nodes}
      onCancelBlobPick={params.onCancelBlobPick}
      onOpenSyncLaneDetailRoute={params.onOpenSyncLaneDetailRoute}
      onPickBlob={params.onPickBlob}
      online={params.online}
      organizationNamesById={params.organizationNamesById}
      openBlobBrowserRoute={params.openBlobBrowserRoute}
      openContainerInfoRoute={params.openContainerInfoRoute}
      openCopyDocumentModal={params.bannerControls?.openCopyDocumentModal}
      openDocumentInfoRoute={params.openDocumentInfoRoute}
      openSyncLanesRoute={params.openSyncLanesRoute}
      openIncomingRoute={params.openIncomingRoute}
      openOutgoingRoute={params.openOutgoingRoute}
      openWriteQueueEntryRoute={params.openWriteQueueEntryRoute}
      recoveryActions={params.recoveryActions}
      recoveryCount={params.recoveryCount}
      refreshRun={params.refreshRun}
      requestAttributionProfileHydration={
        params.requestAttributionProfileHydration
      }
      route={route}
      selectDocumentProjection={params.selectDocumentProjection}
      uploadManager={params.uploadManager}
    />
  );
}

export function renderExplorerContainerInfoDetail(
  params: ExplorerDetailRouteViewParams,
  containerId: string,
) {
  const infoNode = params.nodes.find((node) => node.id === containerId);
  const containerNamesById = new Map(
    params.nodes.map((node) => [node.id, node.name]),
  );
  return (
    <ExplorerContainerInfoPanel
      canManageIcon={canManageContainerIcon(
        infoNode,
        params.isContainerReadOnly(infoNode?.id),
      )}
      containerIcon={infoNode?.icon ?? null}
      containerId={containerId}
      containerName={infoNode?.name}
      containerSyncStatus={infoNode?.syncState.status ?? null}
      containerNamesById={containerNamesById}
      canShareContainer={canWriteContainerNode(infoNode)}
      canShareWithPeer={params.canShareWithPeer}
      loadContainerInfo={params.loadContainerInfo}
      logError={params.logError}
      onOpenGrant={params.onOpenGrant}
      online={params.online}
      readModelProjection={params.readModelProjection}
      readModelRevision={params.readModelRevision}
      readModelScope={params.readModelScope}
      peerUserId={params.peerUserId}
      requestAttributionProfileHydration={
        params.requestAttributionProfileHydration
      }
      resolveUserLabel={params.attributionUserLabelResolver}
      setContainerIcon={params.setContainerIcon}
      primaryDocumentSettings={
        infoNode ? (
          <ContainerPrimaryDocumentField
            scope={params.domainScope}
            node={infoNode}
            documentQueries={params.documentQueries}
            revision={params.documentListRevision}
            readOnly={params.isContainerReadOnly(infoNode.id)}
            setPrimary={params.setContainerPrimaryDocument}
            logError={params.logError}
          />
        ) : null
      }
      shareScope={{
        domainScope: params.domainScope,
        organizationId: params.currentOrganizationId,
        signingFingerprint: params.currentSigningFingerprint,
        userId: params.currentUserId,
      }}
      shareWithGroup={params.shareWithGroup}
      shareWithUser={params.shareWithUser}
    />
  );
}

export function renderExplorerDocumentViewDetail(
  params: ExplorerDetailRouteViewParams,
  route: Parameters<typeof ExplorerDocumentRouteDetail>[0]["route"],
) {
  return (
    <ExplorerDocumentRouteDetail
      activateLinkedContainer={params.activateLinkedContainer}
      attributionUserLabelResolver={params.attributionUserLabelResolver}
      canActivateLinkedContainer={params.canActivateLinkedContainer}
      canMutateDocumentLinks={params.canMutateDocumentLinks}
      documentSummaries={params.documentSummaries}
      linkedContainerIdsByDocumentId={params.linkedContainerIdsByDocumentId}
      loadDocumentInfo={params.loadDocumentInfo}
      loadDocumentSummary={params.loadDocumentSummary}
      logError={params.logError}
      nodes={params.nodes}
      openBlobBrowserRoute={params.openBlobBrowserRoute}
      openWriteQueueEntryRoute={params.openWriteQueueEntryRoute}
      isContainerReadOnly={params.isContainerReadOnly}
      requestAttributionProfileHydration={
        params.requestAttributionProfileHydration
      }
      route={route}
      selectedDocument={params.selectedDocument}
      setDocumentIcon={params.setDocumentIcon}
      setSelectedId={params.setSelectedId}
      showDocumentEditRanges={params.showDocumentEditRanges}
      showLinkedDocumentActivationControls={
        params.showLinkedDocumentActivationControls
      }
      unlinkDocument={params.unlinkDocument}
      versionCopy={params.versionCopy}
    />
  );
}

export function renderExplorerSelectedDocumentDetail(
  params: ExplorerDetailRouteViewParams,
  selectedDocument: DocumentSummary,
) {
  // A document living anywhere under Trash renders read-only: no edit button,
  // no note edit mode, no blob attach/detach. Enforced in the UI only.
  const selectedDocumentInTrash = params.isContainerReadOnly(
    selectedDocument.containerId,
  );
  return (
    <ExplorerDocumentDetail
      accessibleOrganizationIds={params.accessibleOrganizationIds}
      bannerControls={params.bannerControls}
      currentOrganizationId={params.currentOrganizationId}
      currentSigningFingerprint={params.currentSigningFingerprint}
      currentSelfContactLocalId={params.currentSelfContactLocalId}
      currentUserId={params.currentUserId}
      documentListRevision={params.documentListRevision}
      documentQueries={params.documentQueries}
      inTrash={selectedDocumentInTrash}
      logError={params.logError}
      nodes={params.nodes}
      onOpenMenu={params.onDocumentContextMenu}
      online={params.online}
      initialEditing={params.initialEditingSelectedDocument}
      initialFindQuery={params.initialFindQuery}
      onInitialEditingConsumed={params.onInitialEditingSelectedDocumentConsumed}
      readOnly={selectedDocumentInTrash}
      refreshError={params.refreshError}
      selectedDocument={selectedDocument}
      showHeaderSyncIndicator={params.showHeaderSyncIndicator}
    />
  );
}

export function renderExplorerSelectedNodeDetail(
  params: ExplorerDetailRouteViewParams,
  selectedNode: ContainerNode,
) {
  return (
    <ExplorerFolderView
      scope={params.domainScope}
      node={selectedNode}
      revision={params.documentListRevision}
      documentQueries={params.documentQueries}
      onOpenDocument={params.selectDocumentProjection}
      readOnly={params.isContainerReadOnly(selectedNode.id)}
    >
      <ExplorerContainerDetail
        accessibleOrganizationIds={params.accessibleOrganizationIds}
        onRecoveryChanged={params.onRecoveryChanged}
        containerNodes={params.nodes}
        contextTarget={params.contextTarget}
        currentOrganizationId={params.currentOrganizationId}
        currentSigningFingerprint={params.currentSigningFingerprint}
        currentSelfContactLocalId={params.currentSelfContactLocalId}
        currentUserId={params.currentUserId}
        documentListRevision={params.documentListRevision}
        documentQueries={params.documentQueries}
        hasDetachedRecoveryItems={params.hasDetachedRecoveryItems}
        organizationNamesById={params.organizationNamesById}
        uploadManager={params.uploadManager}
        online={params.online}
        listAutoFocusOriginFocus={params.listAutoFocusOriginFocus}
        onAutoFocusListConsumed={params.onAutoFocusListConsumed}
        onAutoFocusSearchConsumed={params.onAutoFocusSearchConsumed}
        openingFocus={params.openingFocus}
        onContainerContextMenu={params.onContainerContextMenu}
        onItemContextMenu={params.onItemContextMenu}
        onOpenContainer={params.onOpenContainer}
        onRequestDocumentFind={params.requestDocumentFind}
        refreshError={params.refreshError}
        selectedNode={selectedNode}
        selectDocumentProjection={params.selectDocumentProjection}
        setSelectedId={params.setSelectedId}
        shouldAutoFocusList={params.shouldAutoFocusList}
        shouldAutoFocusSearch={params.shouldAutoFocusSearch}
        showHeaderSyncIndicator={params.showHeaderSyncIndicator}
        visibleSystemSlots={params.visibleSystemSlots}
      />
    </ExplorerFolderView>
  );
}

export { isExplorerDocumentViewRoute };
