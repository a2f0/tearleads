import type {
  BlobInfo,
  BlobStore,
  ContainerDocumentQueries,
  ContainerInfo,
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
import { ContainerDocumentView } from "../../../document-types/container-views/ContainerDocumentView";
import { ContainerPrimaryDocumentField } from "../../../document-types/container-views/ContainerPrimaryDocumentField";
import type { DocumentAvatarSource } from "../../../document-types/shared/avatar/documentAvatarSource";
import type { ExplorerBlobInfoLoader } from "../../../stores/explorer/blobInfo";
import type { ExplorerDocumentAttributionRangesLoader } from "../../../stores/explorer/documentInfo";
import { isContainerUnderTrash } from "../../../stores/explorer/ExplorerSystemContainers";
import type { SetExplorerDocumentIcon } from "../../../stores/explorer/useSetExplorerDocumentIcon";
import type { BlobPickTarget } from "../../shared/blob-pick/BlobPickProvider";
import type { ExplorerContextMenuTarget } from "../context-menu/ExplorerContextMenu";
import type { ExplorerAttributionProfileHydrationRequester } from "../hooks/explorerAttributionReadModel";
import type { ExplorerUploadManager } from "../hooks/useExplorerUploadManager";
import type { OpenInlineDocument } from "../hooks/useInlineDocumentAction";
import {
  canManageContainerIcon,
  canWriteContainerNode,
} from "../model/containerRules";
import type { ExplorerRoute } from "../routes";
import {
  type ExplorerFolderState,
  ExplorerFolderStatus,
} from "../shared/ExplorerFolderStatus";
import type { MiniAppWindowPosition } from "../types";
import type { ExplorerAttributionUserLabelResolver } from "./attributionDisplay";
import { ExplorerContainerDetail } from "./container/ExplorerContainerDetail";
import { ExplorerContainerInfoPanel } from "./container/ExplorerContainerInfoPanel";
import {
  type ExplorerDocumentBannerControls,
  ExplorerDocumentDetail,
} from "./document/ExplorerDocumentDetail";
import { ExplorerNewStructuredDocumentPanel } from "./document/ExplorerNewStructuredDocumentPanel";
import {
  ExplorerDocumentRouteDetail,
  isExplorerDocumentViewRoute,
} from "./ExplorerDocumentRouteDetail";
import { ExplorerSectionsPanel } from "./ExplorerSectionsPanel";
import type { ExplorerDocumentVersionCopy } from "./history/useExplorerDocumentVersionCopy";
import type { ExplorerRecoveryActions } from "./recovery/useExplorerRecoveryDocumentActions";
import { useExplorerDetailAutoFocus } from "./useExplorerDetailAutoFocus";

type ExplorerNewStructuredDocumentRouteState = Extract<
  ExplorerRoute,
  { view: "new-structured-document" }
>;

function ExplorerNewStructuredDocumentRoutePanel(params: {
  nodes: ReadonlyArray<ContainerNode>;
  openInlineDocument: OpenInlineDocument;
  folderState: ExplorerFolderState;
  route: ExplorerNewStructuredDocumentRouteState;
}) {
  const { nodes, openInlineDocument, folderState, route } = params;
  const creationNode = nodes.find((node) => node.id === route.containerId);

  if (!creationNode || !canWriteContainerNode(creationNode)) {
    return <ExplorerFolderStatus state={folderState} />;
  }

  return (
    <ExplorerNewStructuredDocumentPanel
      key={creationNode.id}
      // Creation replaces the picker route. Do not add an intermediate
      // selection-route history entry for Back to land on.
      onCreateDocument={(documentKind) =>
        openInlineDocument(route.containerId, documentKind)
      }
      selectedNode={creationNode}
    />
  );
}

interface ExplorerDetailPanelProps {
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
  documentAvatarSource: DocumentAvatarSource | null;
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
  loadContainerInfo: (containerId: string) => Promise<ContainerInfo>;
  loadDocumentAttributionRanges: ExplorerDocumentAttributionRangesLoader;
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
  openBlobBrowserRoute: (input?: {
    blobId?: string | null | undefined;
    storageKey?: string | null | undefined;
  }) => void;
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
  // The per-object sync dot beside the detail header's title. The footer tray
  // already reports sync for the whole write queue, so this one — which speaks
  // only for the selected object — stays behind a flag rather than sitting in
  // every viewer's header.
  showHeaderSyncIndicator: boolean;
  showLinkedDocumentActivationControls: boolean;
  // The viewer's derived Trash system slot, used with currentOrganizationId to
  // detect whether the selected object is trashed and should render read-only (no
  // edit button, no editing, no blob attach/detach). Rules-based detection also
  // catches a peer's shared Trash under a foreign org's root. UI-only; the API
  // does not enforce this.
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

function isContainerReadOnly(
  params: ExplorerDetailPanelProps,
  containerId: string | null | undefined,
) {
  return isContainerUnderTrash(params.nodes, containerId, {
    currentOrganizationId: params.currentOrganizationId,
    trashSystemSlot: params.trashSystemSlot,
  });
}

export function ExplorerDetailPanel(params: ExplorerDetailPanelProps) {
  const autoFocus = useExplorerDetailAutoFocus({
    folderState: params.folderState,
    inContainerView:
      params.route.view === "selection" &&
      params.selectedDocument === undefined,
    selectedId: params.selectedNode?.id ?? null,
  });

  return renderExplorerRouteDetail({ ...params, ...autoFocus });
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: Route rendering stays explicit so each Explorer state is easy to follow.
function renderExplorerRouteDetail(
  params: ExplorerDetailPanelProps &
    ReturnType<typeof useExplorerDetailAutoFocus>,
) {
  const { route, selectedDocument, selectedNode } = params;

  // The Sync toolbar action and diagnostics deep links render the full-screen
  // Explorer diagnostics hub in the main pane (the folder tree stays in the
  // sidebar so a container is always one click away). A blob pick in flight
  // renders the hub's bare Blob Browser (the hub hides its tabs mid-pick).
  if (
    route.view === "sync-lanes" ||
    route.view === "sync-lane-detail" ||
    route.view === "blob-browser" ||
    route.view === "outgoing" ||
    route.view === "write-queue-entry" ||
    route.view === "incoming"
  ) {
    return (
      <ExplorerSectionsPanel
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
        route={route}
        selectDocumentProjection={params.selectDocumentProjection}
        uploadManager={params.uploadManager}
      />
    );
  }

  if (route.view === "container-info") {
    const infoNode = params.nodes.find((node) => node.id === route.containerId);
    const containerNamesById = new Map(
      params.nodes.map((node) => [node.id, node.name]),
    );
    return (
      <ExplorerContainerInfoPanel
        canManageIcon={canManageContainerIcon(
          infoNode,
          isContainerReadOnly(params, infoNode?.id),
        )}
        containerIcon={infoNode?.icon ?? null}
        containerId={route.containerId}
        containerName={infoNode?.name}
        containerSyncStatus={infoNode?.syncState.status ?? null}
        containerNamesById={containerNamesById}
        canShareContainer={canWriteContainerNode(infoNode)}
        canShareWithPeer={params.canShareWithPeer}
        loadContainerInfo={params.loadContainerInfo}
        logError={params.logError}
        onOpenGrant={params.onOpenGrant}
        readModelProjection={params.readModelProjection}
        readModelRevision={params.readModelRevision}
        readModelScope={params.readModelScope}
        peerUserId={params.peerUserId}
        resolveUserLabel={params.attributionUserLabelResolver}
        setContainerIcon={params.setContainerIcon}
        primaryDocumentSettings={
          infoNode ? (
            <ContainerPrimaryDocumentField
              scope={params.domainScope}
              node={infoNode}
              documentQueries={params.documentQueries}
              revision={params.documentListRevision}
              readOnly={isContainerReadOnly(params, infoNode.id)}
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

  if (isExplorerDocumentViewRoute(route)) {
    return (
      <ExplorerDocumentRouteDetail
        activateLinkedContainer={params.activateLinkedContainer}
        attributionUserLabelResolver={params.attributionUserLabelResolver}
        canActivateLinkedContainer={params.canActivateLinkedContainer}
        canMutateDocumentLinks={params.canMutateDocumentLinks}
        documentAvatarSource={params.documentAvatarSource}
        documentSummaries={params.documentSummaries}
        linkedContainerIdsByDocumentId={params.linkedContainerIdsByDocumentId}
        loadDocumentAttributionRanges={params.loadDocumentAttributionRanges}
        loadDocumentInfo={params.loadDocumentInfo}
        loadDocumentSummary={params.loadDocumentSummary}
        logError={params.logError}
        nodes={params.nodes}
        openBlobBrowserRoute={params.openBlobBrowserRoute}
        openWriteQueueEntryRoute={params.openWriteQueueEntryRoute}
        isContainerReadOnly={(containerId) =>
          isContainerReadOnly(params, containerId)
        }
        requestAttributionProfileHydration={
          params.requestAttributionProfileHydration
        }
        route={route}
        selectedDocument={selectedDocument}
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

  if (route.view === "new-structured-document") {
    return (
      <ExplorerNewStructuredDocumentRoutePanel
        nodes={params.nodes}
        openInlineDocument={params.openInlineDocument}
        folderState={params.folderState}
        route={route}
      />
    );
  }

  if (selectedDocument) {
    // A document living anywhere under Trash renders read-only: no edit button,
    // no note edit mode, no blob attach/detach. Enforced in the UI only.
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
        logError={params.logError}
        nodes={params.nodes}
        online={params.online}
        initialEditing={params.initialEditingSelectedDocument}
        onInitialEditingConsumed={
          params.onInitialEditingSelectedDocumentConsumed
        }
        readOnly={isContainerReadOnly(params, selectedDocument.containerId)}
        refreshError={params.refreshError}
        selectedDocument={selectedDocument}
        showHeaderSyncIndicator={params.showHeaderSyncIndicator}
      />
    );
  }

  if (selectedNode) {
    return (
      <ContainerDocumentView
        scope={params.domainScope}
        node={selectedNode}
        revision={params.documentListRevision}
        documentQueries={params.documentQueries}
        onOpenDocument={params.selectDocumentProjection}
        readOnly={isContainerReadOnly(params, selectedNode.id)}
      >
        <ExplorerContainerDetail
          accessibleOrganizationIds={params.accessibleOrganizationIds}
          onRecoveryChanged={params.onRecoveryChanged}
          containerNodes={params.nodes}
          documentAvatarSource={params.documentAvatarSource}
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
          onAutoFocusListConsumed={params.onAutoFocusListConsumed}
          onAutoFocusSearchConsumed={params.onAutoFocusSearchConsumed}
          openingFocus={params.openingFocus}
          onContainerContextMenu={params.onContainerContextMenu}
          onItemContextMenu={params.onItemContextMenu}
          onKeyboardOpenContainer={params.onKeyboardOpenContainer}
          refreshError={params.refreshError}
          selectedNode={selectedNode}
          selectDocumentProjection={params.selectDocumentProjection}
          setSelectedId={params.setSelectedId}
          shouldAutoFocusList={params.shouldAutoFocusList}
          shouldAutoFocusSearch={params.shouldAutoFocusSearch}
          showHeaderSyncIndicator={params.showHeaderSyncIndicator}
          visibleSystemSlots={params.visibleSystemSlots}
        />
      </ContainerDocumentView>
    );
  }

  return <ExplorerFolderStatus state={params.folderState} />;
}
