import type {
  DomainScope,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import {
  useMiniAppRouteSegments,
  useWindowFileMenuItem,
  useWindowRefreshMenuItem,
  useWindowSidebar,
} from "@tearleads/windowing";
import { useCallback, useEffect } from "react";
import {
  MiniAppRoot,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { useOrganizationBilling } from "../../providers/billing/BillingProvider";
import { useBillingBlockedOrganizationIds } from "../../providers/billing/useBillingBlockedOrganizationIds";
import { useAppFeatureFlags } from "../../providers/feature-flags/AppFeatureFlagsProvider";
import { useAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  type RuntimeSnapshot,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { usePeerUserId } from "../../shell/pane/dual-pane";
import { useExplorer } from "../../stores/explorer/ExplorerProvider";
import {
  BlobPickProvider,
  useBlobPick,
} from "../shared/blob-pick/BlobPickProvider";
import { useMiniAppBusActions } from "../shared/bus/bus";
import { SystemBootstrapGate } from "../shared/gates/SystemBootstrapGate";
import { ExplorerContextMenuLayer } from "./context-menu/ExplorerContextMenuLayer";
import type { ExplorerAttributionUserLabelResolver } from "./detail/attributionDisplay";
import { ExplorerDetailPanel } from "./detail/ExplorerDetailPanel";
import {
  ExplorerItemViewProvider,
  useExplorerItemViewState,
} from "./detail/item-views/explorerItemViewContext";
import { useExplorerViewBreadcrumb } from "./diagnostics/useExplorerViewBreadcrumb";
import { useExplorerRoutedChromeActions } from "./ExplorerRoutedChrome";
import type { ExplorerAttributionProfileHydrationRequester } from "./hooks/explorerAttributionReadModel";
import { useExplorerDocumentDownload } from "./hooks/useExplorerDocumentDownload";
import { useExplorerModel } from "./hooks/useExplorerModel";
import { useExplorerOrganizationPresentation } from "./hooks/useExplorerOrganizationPresentation";
import { usePeerShareAdmission } from "./hooks/usePeerShareAdmission";
import { EXPLORER_LABELS } from "./labels";
import { ExplorerModalLayer } from "./modal/view";
import { ExplorerPurgeProgressModal } from "./purge-progress/ExplorerPurgeProgressModal";
import { useExplorerSearchBridge } from "./toolbar/useExplorerSearchBridge";
import { useExplorerToolbarUpload } from "./toolbar/useExplorerToolbarUpload";
import type { MiniAppWindowPosition } from "./types";
import "./Explorer.css";

// Keep root-tree catch-up once per identity/database scope across responsive
// Explorer remounts; a real scope switch rotates the weakly held marker.
const catchupCompletedScopes = new WeakSet<DomainScope>();

interface ExplorerGrantOrgManagerTarget {
  containerId: string;
  subjectId: string;
  subjectType: "group" | "user";
}

function useOpenGrantInOrgManager() {
  const { openMiniApp } = useMiniAppBusActions();

  return useCallback(
    (
      grant: ExplorerGrantOrgManagerTarget,
      position?: MiniAppWindowPosition,
    ) => {
      openMiniApp({
        appId: "org-manager",
        message: {
          appId: "org-manager",
          containerId: grant.containerId,
          subjectId: grant.subjectId,
          subjectType: grant.subjectType,
          type: "open-grant",
        },
        // org-manager derives (and URL-syncs) the grant detail route from this
        // message via openGrantRoute, so we deliberately send no pathSegments —
        // that keeps Explorer from importing org-manager's route formatter and
        // reaching across the mini-app boundary.
        ...(position ? { position } : {}),
      });
    },
    [openMiniApp],
  );
}

type ExplorerModel = ReturnType<typeof useExplorerModel>;

interface BlobPickPanelProps {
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

function explorerDetailRouteAndRecoveryProps(model: ExplorerModel) {
  const { modalState, routeState } = model;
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
    onOpenSyncLaneDetailRoute: routeState.openSyncLaneDetailRoute,
    openBlobBrowserRoute: routeState.openBlobBrowserRoute,
    openContainerInfoRoute: routeState.openContainerInfoRoute,
    openDocumentInfoRoute: routeState.openDocumentInfoRoute,
    openIncomingRoute: routeState.openIncomingRoute,
    openOutgoingRoute: routeState.openOutgoingRoute,
    openSyncLanesRoute: routeState.openSyncLanesRoute,
    openWriteQueueEntryRoute: routeState.openWriteQueueEntryRoute,
    recoveryActions: model.recoveryActions,
    recoveryCount: model.recoveryCount,
    route: routeState.route,
    setSelectedId: routeState.selectExplorerItem,
  };
}

function ExplorerDetailPanelWithBlobPick(params: BlobPickPanelProps) {
  const blobPick = useBlobPick();
  const { isEnabled } = useAppFeatureFlags();
  const { appData, model } = params;
  const dbReady = appData.infra.dbStatus === "ready";

  return (
    <ExplorerDetailPanel
      {...explorerDetailRouteAndRecoveryProps(model)}
      onRecoveryChanged={model.onRecoveryChanged}
      activateLinkedContainer={model.activateLinkedContainer}
      attributionUserLabelResolver={params.resolveAttributionUserLabel}
      blobPickTarget={blobPick.pickTarget}
      blobStore={appData.infra.blobStore}
      billingBlockedOrganizationId={params.billingBlockedOrganizationId}
      billingBlockedOrganizationIds={params.billingBlockedOrganizationIds}
      canActivateLinkedContainer={dbReady}
      dbReady={dbReady}
      canMutateDocumentLinks={model.canMutateDocumentLinks}
      canShareWithPeer={model.canShareWithPeer}
      documentAvatarSource={model.documentAvatarSource}
      contextTarget={model.contextMenuState.contextMenu?.id ?? null}
      currentOrganizationId={appData.auth.organizationId}
      currentSigningFingerprint={appData.crypto.signingFingerprint}
      currentSelfContactLocalId={model.currentSelfContactLocalId}
      currentUserId={appData.auth.userId}
      documentListRevision={model.documentListRevision}
      documentQueries={model.documentQueries}
      documentSummaries={model.documentSummaries}
      domainScope={appData.state.domainScope}
      uploadManager={model.uploadManager}
      initialEditingSelectedDocument={model.selectedDocumentStartsInEditMode}
      isAuthenticated={appData.auth.isAuthenticated}
      linkedContainerIdsByDocumentId={model.linkedContainerIdsByDocumentId}
      loadBlobInfo={model.loadBlobInfo}
      loadContainerInfo={model.loadContainerInfo}
      loadDocumentAttributionRanges={model.loadDocumentAttributionRanges}
      loadDocumentInfo={model.loadDocumentInfo}
      loadDocumentSummary={model.loadDocumentSummary}
      logError={appData.util.logError}
      nodes={model.explorer.nodes}
      online={appData.state.online}
      organizationNamesById={model.organizationNamesById}
      readModelProjection={params.readModelProjection}
      readModelRevision={params.readModelRevision}
      readModelScope={params.readModelScope}
      requestAttributionProfileHydration={
        params.requestAttributionProfileHydration
      }
      onCancelBlobPick={blobPick.cancelBlobPick}
      onContainerContextMenu={model.contextMenuState.handleContainerContextMenu}
      onItemContextMenu={model.contextMenuState.handleItemContextMenu}
      onOpenGrant={params.onOpenGrant}
      onPickBlob={blobPick.resolveBlobPick}
      openInlineDocument={model.openInlineDocument}
      onInitialEditingSelectedDocumentConsumed={
        model.consumeInitialDocumentEditing
      }
      peerUserId={model.peerUserId}
      folderState={model.folderState}
      refreshError={model.refreshError}
      selectDocumentProjection={model.selectDocumentProjection}
      selectedNode={model.selection.selectedNode}
      selectedDocument={model.selection.selectedDocument}
      setContainerIcon={model.explorer.setContainerIcon}
      setContainerPrimaryDocument={model.explorer.setContainerPrimaryDocument}
      setDocumentIcon={model.setDocumentIcon}
      trashSystemSlot={model.explorer.trashSystemSlot}
      showDocumentEditRanges={isEnabled("document-edit-ranges")}
      showHeaderSyncIndicator={isEnabled("explorer-header-sync-indicator")}
      showLinkedDocumentActivationControls={isEnabled(
        "linked-document-activation-controls",
      )}
      shareWithGroup={model.explorer.shareWithGroup}
      shareWithUser={model.explorer.shareWithUser}
      unlinkDocument={model.unlinkDocument}
      versionCopy={model.documentVersionCopy}
      visibleSystemSlots={model.explorer.visibleSystemSlots}
    />
  );
}

export function Explorer() {
  return (
    <SystemBootstrapGate message="Setting up your workspace">
      <ExplorerContent />
    </SystemBootstrapGate>
  );
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: Explorer composes the mini-app shell from model state.
function ExplorerContent() {
  const appData = useTearleadsRuntime();
  const billing = useOrganizationBilling();
  // Ask the host shell, not the global router: in a window this is the window's
  // own Back stack, in the routed shell it is browser history.
  const { canGoBack: historyCanGoBack, goBack: historyGoBack } =
    useMiniAppRouteSegments("explorer");
  const hostConfig = useAppHostConfig();
  const explorer = usePeerShareAdmission(useExplorer());
  const { setSidebar } = useWindowSidebar();
  const peerUserId = usePeerUserId();
  const billingBlockedOrganizationId =
    billing.view && !billing.view.canSync
      ? (billing.billing?.organizationId ?? null)
      : null;
  const billingBlockedOrganizationIds = useBillingBlockedOrganizationIds({
    activeBillingBlockedOrganizationId: billingBlockedOrganizationId,
    activeOrganizationId: appData.auth.organizationId ?? null,
    identityKey: appData.auth.isAuthenticated ? appData.auth.userId : null,
  });
  const model = useExplorerModel(
    appData,
    explorer,
    setSidebar,
    hostConfig.profile.features.explorerPeerSharing,
    peerUserId,
  );
  const { modalState, routeState } = model;
  const organizationPresentation = useExplorerOrganizationPresentation({
    appData,
    view: routeState.route.view,
  });
  useExplorerViewBreadcrumb({
    containerId: model.selection.activeContainerId,
    documentSelected: Boolean(model.selection.selectedDocument),
    rootSelected: model.selection.selectedNode?.parentId === null,
    trashContainerId: explorer.trashContainerId,
  });
  const catchupScope = appData.state.domainScope;
  useEffect(() => {
    if (
      catchupCompletedScopes.has(catchupScope) ||
      !appData.auth.isAuthenticated ||
      appData.infra.dbStatus !== "ready" ||
      !model.explorer.ready
    ) {
      return;
    }

    if (appData.state.events.length === 0) {
      return;
    }

    catchupCompletedScopes.add(catchupScope);
    void model.handleOpenCatchup();
  }, [
    appData.auth.isAuthenticated,
    appData.infra.dbStatus,
    appData.state.events.length,
    catchupScope,
    model.explorer.ready,
    model.handleOpenCatchup,
  ]);
  const openGrantInOrgManager = useOpenGrantInOrgManager();
  const activeContainerId = model.selection.activeContainerId;
  const openSearchInContainer = useExplorerSearchBridge(activeContainerId);
  const openStructuredDocumentGrid = useCallback(() => {
    // The File menu bypasses the context menu, so repeat the same
    // system-container creation gate before routing to the creation panel.
    if (
      activeContainerId &&
      model.canCreateStructuredDocumentInActiveContainer
    ) {
      routeState.openNewStructuredDocumentRoute(activeContainerId);
    }
  }, [
    activeContainerId,
    model.canCreateStructuredDocumentInActiveContainer,
    routeState.openNewStructuredDocumentRoute,
  ]);
  const returnToDocumentFromBlobPick = useCallback(
    (localId: string, containerId: string) => {
      // The blob picker navigates away and remounts the document, discarding its
      // local edit-mode state. "Choose Blob" is only reachable from edit mode, so
      // re-arm edit mode for the returning document — otherwise attaching a blob
      // silently drops the user back to read mode mid-attach.
      model.markDocumentStartsInEditMode(localId);
      // The picker was pushed on top of the document, so step back to that
      // entry instead of pushing the document again: Back from the document
      // then leaves it, rather than reopening the blob browser.
      if (historyCanGoBack) {
        historyGoBack();
        return;
      }
      // Nothing to step back to: put the document in the picker's place.
      routeState.selectExplorerDocument(localId, containerId, {
        replace: true,
      });
    },
    [
      historyCanGoBack,
      historyGoBack,
      model.markDocumentStartsInEditMode,
      routeState.selectExplorerDocument,
    ],
  );
  const toolbarUpload = useExplorerToolbarUpload(model.uploadManager);
  const itemView = useExplorerItemViewState();
  useExplorerRoutedChromeActions({
    historyCanGoBack,
    itemView,
    model,
    openStructuredDocumentGrid,
    triggerUpload: toolbarUpload.triggerUpload,
  });
  const openNewContactDocument = useCallback(
    (containerId: string) => {
      model.openInlineDocument(containerId, "contact");
    },
    [model.openInlineDocument],
  );
  const downloadDocument = useExplorerDocumentDownload({
    blobStore: appData.infra.blobStore,
    loadDocumentInfo: model.loadDocumentInfo,
    logError: appData.util.logError,
  });
  useWindowFileMenuItem({
    disabled:
      !model.explorer.ready ||
      !model.canCreateStructuredDocumentInActiveContainer,
    id: "explorer-new-structured-document",
    label: EXPLORER_LABELS.newStructuredDocumentAction,
    onClick: openStructuredDocumentGrid,
    priority: 100,
  });
  useWindowFileMenuItem({
    disabled: !model.explorer.ready,
    id: "explorer-blob-browser",
    label: EXPLORER_LABELS.blobBrowserAction,
    onClick: routeState.openBlobBrowserRoute,
    priority: 110,
  });
  useWindowFileMenuItem({
    id: "explorer-sync-lanes",
    label: EXPLORER_LABELS.syncLanesAction,
    onClick: routeState.openSyncLanesRoute,
    priority: 120,
  });
  useWindowRefreshMenuItem({
    disabled: !model.explorer.ready || model.isRefreshing,
    onCancel: model.handleCancelRefresh,
    onRefresh: model.handleRefresh,
    priority: 100,
    refreshing: model.isRefreshing,
  });

  return (
    <MiniAppRoot
      className="explorer"
      data-document-link-projection-version={
        model.documentLinkProjectionVersion
      }
    >
      {modalState.backgroundActionError && (
        <MiniAppStatus role="alert" tone="error">
          {modalState.backgroundActionError}
        </MiniAppStatus>
      )}
      {toolbarUpload.input}
      <BlobPickProvider
        loadBlobInfo={model.loadBlobInfo}
        openBlobBrowserRoute={routeState.openBlobBrowserRoute}
        pickerRouteActive={routeState.route.view === "blob-browser"}
        returnToDocumentRoute={returnToDocumentFromBlobPick}
      >
        <ExplorerItemViewProvider value={itemView.view}>
          <ExplorerDetailPanelWithBlobPick
            appData={appData}
            billingBlockedOrganizationId={billingBlockedOrganizationId}
            billingBlockedOrganizationIds={billingBlockedOrganizationIds}
            model={model}
            readModelProjection={organizationPresentation.projection}
            readModelRevision={organizationPresentation.revision}
            readModelScope={organizationPresentation.scope}
            requestAttributionProfileHydration={
              organizationPresentation.requestAttributionProfileHydration
            }
            resolveAttributionUserLabel={
              organizationPresentation.resolveAttributionUserLabel
            }
            onOpenGrant={openGrantInOrgManager}
          />
        </ExplorerItemViewProvider>
      </BlobPickProvider>
      <ExplorerContextMenuLayer
        canCopySelectedDocument={model.canCopyContextMenuDocument}
        canDiscardSelectedDocument={model.canDiscardContextMenuDocument}
        canEditContextMenuContact={model.canEditContextMenuContact}
        editContact={(localId, containerId) => {
          model.markDocumentStartsInEditMode(localId);
          model.selectDocumentProjection(localId, containerId);
        }}
        canDeleteSelectedDocument={model.canDeleteContextMenuDocument}
        canDownloadSelectedDocument={model.canDownloadContextMenuDocument}
        canLinkSelectedDocument={model.canLinkContextMenuDocument}
        canMoveSelectedDocument={model.canMoveContextMenuDocument}
        canPurgeSelectedDocument={model.canPurgeContextMenuDocument}
        contextMenuContactUserId={model.contextMenuContactUserId}
        contextMenuState={model.contextMenuState}
        deleteDocument={model.deleteDocument}
        downloadDocument={downloadDocument}
        moveContainerToTrash={model.moveContainerToTrash}
        openContainerInfoRoute={routeState.openContainerInfoRoute}
        openCopyDocumentModal={modalState.openCopyDocumentModal}
        openCreateChildModal={modalState.openCreateChildModal}
        openDiscardLocalDocumentModal={modalState.openDiscardLocalDocumentModal}
        openDocument={model.selectDocumentProjection}
        openDocumentInfoRoute={routeState.openDocumentInfoRoute}
        openEmptyTrashModal={modalState.openEmptyTrashModal}
        openLinkDocumentModal={modalState.openLinkDocumentModal}
        openMoveDocumentModal={modalState.openMoveDocumentModal}
        openMoveModal={modalState.openMoveModal}
        openNewContactDocument={openNewContactDocument}
        openNewStructuredDocumentRoute={
          routeState.openNewStructuredDocumentRoute
        }
        openPurgeModal={modalState.openPurgeModal}
        openRenameModal={modalState.openRenameModal}
        openSearchInContainer={openSearchInContainer}
        purgeDocument={model.purgeDocument}
        triggerUpload={toolbarUpload.triggerUpload}
      />
      <ExplorerModalLayer
        closeModal={modalState.closeModal}
        draftName={modalState.draftName}
        draftTargetContainerId={modalState.draftTargetContainerId}
        handleModalSubmit={modalState.handleModalSubmit}
        isSubmittingModal={modalState.isSubmittingModal}
        modalError={modalState.modalError}
        modalState={modalState.modalState}
        moveTargetOptions={modalState.moveTargetOptions}
        nameInputRef={modalState.nameInputRef}
        peerUserId={model.peerUserId}
        setDraftName={modalState.setDraftName}
        setModalError={modalState.setModalError}
        setDraftTargetContainerId={modalState.setDraftTargetContainerId}
        targetSelectRef={modalState.targetSelectRef}
      />
      <ExplorerPurgeProgressModal
        run={model.purgeRun.run}
        onCancel={model.purgeRun.cancel}
        onClose={model.purgeRun.dismiss}
      />
    </MiniAppRoot>
  );
}
