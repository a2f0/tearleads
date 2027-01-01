import type { OrganizationDirectoryAndGroups } from "@tearleads/client-sdk";
import { useAppFeatureFlags } from "../../../../providers/feature-flags/AppFeatureFlagsProvider";
import type { RuntimeSnapshot } from "../../../../providers/sdk/TearleadsProvider";
import { useBlobPick } from "../../../shared/blob-pick/BlobPickProvider";
import type { ExplorerAttributionProfileHydrationRequester } from "../../hooks/explorerAttributionReadModel";
import type { useExplorerModel } from "../../hooks/useExplorerModel";
import type { ExplorerGrantOrgManagerTarget } from "../../shared/useOpenGrantInOrgManager";
import type { MiniAppWindowPosition } from "../../types";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import {
  ExplorerDetailPanel,
  type ExplorerDetailPanelProps,
} from "../ExplorerDetailPanel";
import { ExplorerNavigationProviders } from "./ExplorerNavigationProviders";

type ExplorerModel = ReturnType<typeof useExplorerModel>;

export interface BlobPickPanelProps {
  appData: RuntimeSnapshot;
  billingBlockedOrganizationId: string | null;
  billingBlockedOrganizationIds: ReadonlySet<string>;
  model: ExplorerModel;
  readModelProjection: OrganizationDirectoryAndGroups | null;
  readModelRevision: number;
  readModelScope: object | null;
  requestAttributionProfileHydration: ExplorerAttributionProfileHydrationRequester;
  resolveAttributionUserLabel: ExplorerAttributionUserLabelResolver;
  onOpenGrant: (
    grant: ExplorerGrantOrgManagerTarget,
    position?: MiniAppWindowPosition,
  ) => void;
}

function explorerDetailRouteProps(model: ExplorerModel) {
  const { contextMenuState, modalState, routeState } = model;
  return {
    accessibleOrganizationIds: model.accessibleOrganizationIds,
    bannerControls: {
      canMove: model.canMoveSelectedDocument,
      canSaveCopy: model.canCopySelectedDocument,
      openCopyDocumentModal: modalState.openCopyDocumentModal,
      openDiscardLocalDocumentModal: modalState.openDiscardLocalDocumentModal,
      openMoveDocumentModal: modalState.openMoveDocumentModal,
      openRestoreDocumentModal: modalState.openRestoreDocumentModal,
      openWriteQueueEntryRoute: routeState.openWriteQueueEntryRoute,
      recoveryActions: model.recoveryActions,
    },
    onContainerContextMenu: contextMenuState.handleContainerContextMenu,
    onDocumentContextMenu: contextMenuState.handleDocumentContextMenu,
    onItemContextMenu: contextMenuState.handleItemContextMenu,
    onOpenSyncLaneDetailRoute: routeState.openSyncLaneDetailRoute,
    openBlobBrowserRoute: routeState.openBlobBrowserRoute,
    openContainerInfoRoute: routeState.openContainerInfoRoute,
    openDocumentInfoRoute: routeState.openDocumentInfoRoute,
    openIncomingRoute: routeState.openIncomingRoute,
    openOutgoingRoute: routeState.openOutgoingRoute,
    openSyncLanesRoute: routeState.openSyncLanesRoute,
    openWriteQueueEntryRoute: routeState.openWriteQueueEntryRoute,
    hasDetachedRecoveryItems: model.hasDetachedRecoveryItems,
    recoveryActions: model.recoveryActions,
    recoveryCount: model.recoveryCount,
    refreshRun: {
      error: model.refreshError,
      onCancel: model.handleCancelRefresh,
      refreshing: model.isRefreshing,
    },
    route: routeState.route,
    setSelectedId: routeState.selectExplorerItem,
  };
}

function explorerDetailContentProps(model: ExplorerModel) {
  return {
    onRecoveryChanged: model.onRecoveryChanged,
    activateLinkedContainer: model.activateLinkedContainer,
    canMutateDocumentLinks: model.canMutateDocumentLinks,
    canShareWithPeer: model.canShareWithPeer,
    contextTarget: model.contextMenuState.contextMenu?.id ?? null,
    currentSelfContactLocalId: model.currentSelfContactLocalId,
    documentListRevision: model.documentListRevision,
    documentQueries: model.documentQueries,
    documentSummaries: model.documentSummaries,
    uploadManager: model.uploadManager,
    initialEditingSelectedDocument: model.selectedDocumentStartsInEditMode,
    linkedContainerIdsByDocumentId: model.linkedContainerIdsByDocumentId,
    loadBlobInfo: model.loadBlobInfo,
    loadContainerInfo: model.loadContainerInfo,
    loadDocumentInfo: model.loadDocumentInfo,
    loadDocumentSummary: model.loadDocumentSummary,
    nodes: model.explorer.nodes,
    organizationNamesById: model.organizationNamesById,
    openInlineDocument: model.openInlineDocument,
    onInitialEditingSelectedDocumentConsumed:
      model.consumeInitialDocumentEditing,
    peerUserId: model.peerUserId,
    folderState: model.folderState,
    refreshError: model.refreshError,
    selectDocumentProjection: model.selectDocumentProjection,
    selectedNode: model.selection.selectedNode,
    selectedDocument: model.selection.selectedDocument,
    setContainerIcon: model.explorer.setContainerIcon,
    setContainerPrimaryDocument: model.explorer.setContainerPrimaryDocument,
    setDocumentIcon: model.setDocumentIcon,
    trashSystemSlot: model.explorer.trashSystemSlot,
    shareWithGroup: model.explorer.shareWithGroup,
    shareWithUser: model.explorer.shareWithUser,
    unlinkDocument: model.unlinkDocument,
    versionCopy: model.documentVersionCopy,
    visibleSystemSlots: model.explorer.visibleSystemSlots,
  };
}

export function ExplorerDetailPanelWithBlobPick(params: BlobPickPanelProps) {
  const blobPick = useBlobPick();
  const { isEnabled } = useAppFeatureFlags();
  const { appData, model } = params;
  const dbReady = appData.infra.dbStatus === "ready";
  const detailProps: ExplorerDetailPanelProps = {
    ...explorerDetailRouteProps(model),
    ...explorerDetailContentProps(model),
    attributionUserLabelResolver: params.resolveAttributionUserLabel,
    blobPickTarget: blobPick.pickTarget,
    blobStore: appData.infra.blobStore,
    billingBlockedOrganizationId: params.billingBlockedOrganizationId,
    billingBlockedOrganizationIds: params.billingBlockedOrganizationIds,
    canActivateLinkedContainer: dbReady,
    dbReady,
    currentOrganizationId: appData.auth.organizationId,
    currentSigningFingerprint: appData.crypto.signingFingerprint,
    currentUserId: appData.auth.userId,
    domainScope: appData.state.domainScope,
    isAuthenticated: appData.auth.isAuthenticated,
    logError: appData.util.logError,
    online: appData.state.online,
    readModelProjection: params.readModelProjection,
    readModelRevision: params.readModelRevision,
    readModelScope: params.readModelScope,
    requestAttributionProfileHydration:
      params.requestAttributionProfileHydration,
    onCancelBlobPick: blobPick.cancelBlobPick,
    onOpenGrant: params.onOpenGrant,
    onPickBlob: blobPick.resolveBlobPick,
    showDocumentEditRanges: isEnabled("document-edit-ranges"),
    showHeaderSyncIndicator: isEnabled("explorer-header-sync-indicator"),
    showLinkedDocumentActivationControls: isEnabled(
      "linked-document-activation-controls",
    ),
  };

  return (
    <ExplorerNavigationProviders routeState={model.routeState}>
      <ExplorerDetailPanel {...detailProps} />
    </ExplorerNavigationProviders>
  );
}
