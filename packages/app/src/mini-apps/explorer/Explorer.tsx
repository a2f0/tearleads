import type { DomainScope } from "@tearleads/client-sdk";
import {
  useMiniAppRouteSegments,
  useWindowFileMenuItem,
  useWindowSidebar,
} from "@tearleads/windowing";
import { useCallback, useEffect } from "react";
import {
  MiniAppBusyDialog,
  MiniAppRoot,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { useOrganizationBilling } from "../../providers/billing/BillingProvider";
import { useBillingBlockedOrganizationIds } from "../../providers/billing/useBillingBlockedOrganizationIds";
import { useAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  type RuntimeSnapshot,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { usePeerUserId } from "../../shell/pane/dual-pane";
import { useExplorerLocalDocumentInfoLoader } from "../../stores/explorer/documentInfoLocal";
import { useExplorer } from "../../stores/explorer/ExplorerProvider";
import { BlobPickProvider } from "../shared/blob-pick/BlobPickProvider";
import { SystemBootstrapGate } from "../shared/gates/SystemBootstrapGate";
import { ExplorerContextMenuLayer } from "./context-menu/ExplorerContextMenuLayer";
import {
  ExplorerItemViewProvider,
  useExplorerItemViewState,
} from "./detail/item-views/explorerItemViewContext";
import { ExplorerDetailPanelWithBlobPick } from "./detail/row-detail/ExplorerDetailPanelWithBlobPick";
import { useExplorerViewBreadcrumb } from "./diagnostics/useExplorerViewBreadcrumb";
import { useExplorerRoutedChromeActions } from "./ExplorerRoutedChrome";
import { useExplorerDocumentDownload } from "./hooks/useExplorerDocumentDownload";
import { useExplorerModel } from "./hooks/useExplorerModel";
import { useExplorerOrganizationPresentation } from "./hooks/useExplorerOrganizationPresentation";
import { EXPLORER_LABELS } from "./labels";
import { ExplorerModalLayer } from "./modal/view";
import { ExplorerPurgeProgressModal } from "./purge-progress/ExplorerPurgeProgressModal";
import { useOpenGrantInOrgManager } from "./shared/useOpenGrantInOrgManager";
import { usePeerShareAdmission } from "./shared/usePeerShareAdmission";
import { useExplorerRefreshMenuItems } from "./toolbar/useExplorerRefreshMenuItems";
import { useExplorerSearchBridge } from "./toolbar/useExplorerSearchBridge";
import { useExplorerToolbarUpload } from "./toolbar/useExplorerToolbarUpload";
import "./Explorer.css";

// Keep root-tree catch-up once per identity/database scope across responsive
// Explorer remounts; a real scope switch rotates the weakly held marker.
const catchupCompletedScopes = new WeakSet<DomainScope>();

type ExplorerModel = ReturnType<typeof useExplorerModel>;

function useExplorerCatchupEffect(
  appData: RuntimeSnapshot,
  model: ExplorerModel,
) {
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
}

function useExplorerFileMenuItems(
  model: ExplorerModel,
  openStructuredDocumentGrid: () => void,
) {
  const { routeState } = model;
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
  useExplorerRefreshMenuItems({
    onCancel: model.handleCancelRefresh,
    onRebuild: model.handleRebuild,
    onRefresh: model.handleRefresh,
    ready: model.explorer.ready,
    refreshing: model.isRefreshing,
    showRebuild: routeState.route.view === "sync-lanes",
  });
}

function useExplorerContentActions(params: {
  appData: RuntimeSnapshot;
  historyCanGoBack: boolean;
  historyGoBack: () => void;
  model: ExplorerModel;
}) {
  const { appData, historyCanGoBack, historyGoBack, model } = params;
  const { routeState } = model;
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
      // Re-arm edit mode before returning from the blob picker so remounting
      // the document does not drop the user out of edit mode mid-attach.
      model.markDocumentStartsInEditMode(localId);
      // Step back over the picker entry when history allows so Back leaves the
      // document instead of reopening the blob browser.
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
  const selectionToolbar = useExplorerRoutedChromeActions({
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
  const loadLocalDocumentInfo = useExplorerLocalDocumentInfoLoader();
  const downloadDocument = useExplorerDocumentDownload({
    blobStore: appData.infra.blobStore,
    loadDocumentInfo: loadLocalDocumentInfo,
    logError: appData.util.logError,
  });
  useExplorerFileMenuItems(model, openStructuredDocumentGrid);

  return {
    downloadDocument,
    itemView,
    openGrantInOrgManager,
    openNewContactDocument,
    openSearchInContainer,
    returnToDocumentFromBlobPick,
    selectionToolbar,
    toolbarUpload,
  };
}

function ExplorerOverlays(params: {
  downloadDocument: ReturnType<typeof useExplorerDocumentDownload>;
  model: ExplorerModel;
  openNewContactDocument: (containerId: string) => void;
  openSearchInContainer: (containerId: string) => void;
  triggerUpload: (containerId: string) => void;
}) {
  const {
    downloadDocument,
    model,
    openNewContactDocument,
    openSearchInContainer,
    triggerUpload,
  } = params;
  const { modalState, routeState } = model;

  return (
    <>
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
        triggerUpload={triggerUpload}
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
      {model.purgingDocument && (
        <MiniAppBusyDialog
          description={EXPLORER_LABELS.documentPurgeBusyDescription}
          label={EXPLORER_LABELS.documentPurgeBusy}
        />
      )}
    </>
  );
}

export function Explorer() {
  return (
    <SystemBootstrapGate message="Setting up your workspace">
      <ExplorerContent />
    </SystemBootstrapGate>
  );
}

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
  useExplorerCatchupEffect(appData, model);
  const actions = useExplorerContentActions({
    appData,
    historyCanGoBack,
    historyGoBack,
    model,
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
      {actions.toolbarUpload.input}
      {actions.selectionToolbar}
      <BlobPickProvider
        loadBlobInfo={model.loadBlobInfo}
        openBlobBrowserRoute={routeState.openBlobBrowserRoute}
        pickerRouteActive={routeState.route.view === "blob-browser"}
        returnToDocumentRoute={actions.returnToDocumentFromBlobPick}
      >
        <ExplorerItemViewProvider value={actions.itemView.view}>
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
            onOpenGrant={actions.openGrantInOrgManager}
          />
        </ExplorerItemViewProvider>
      </BlobPickProvider>
      <ExplorerOverlays
        downloadDocument={actions.downloadDocument}
        model={model}
        openNewContactDocument={actions.openNewContactDocument}
        openSearchInContainer={actions.openSearchInContainer}
        triggerUpload={actions.toolbarUpload.triggerUpload}
      />
    </MiniAppRoot>
  );
}
