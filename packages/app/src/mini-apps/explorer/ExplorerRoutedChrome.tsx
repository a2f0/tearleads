import { type ReactNode, useMemo } from "react";
import { useMiniAppDetailBackAction } from "../../components/mini-app/useMiniAppDetailBackAction";
import { chromeOwnsRouteBackedDetailBack } from "../../navigation/routeBackedDetailBack";
import { isExplorerOrphanedDocumentsId } from "../../stores/explorer/orphanedDocuments";
import type { useExplorerModel } from "./hooks/useExplorerModel";
import { EXPLORER_LABELS } from "./labels";
import { getExplorerContainerActions } from "./model/explorerContainerActions";
import {
  getExplorerDocumentActions,
  getExplorerDocumentKind,
} from "./model/explorerDocumentActions";
import { ExplorerActionToolbar } from "./toolbar/ExplorerActionToolbar";
import { useExplorerHubToolbarActions } from "./toolbar/ExplorerHubToolbarActions";
import { useExplorerItemViewToolbarAction } from "./toolbar/useExplorerItemViewToolbarAction";

type ExplorerModel = ReturnType<typeof useExplorerModel>;

/**
 * Registers Explorer's Back override and toolbar actions for the current
 * route. The selected folder's and document's actions come from their action
 * layouts (see EXPLORER_CONTAINER_ACTION_LAYOUTS and
 * EXPLORER_DOCUMENT_ACTION_LAYOUTS) and register through the returned
 * element, which the caller renders.
 */
export function useExplorerRoutedChromeActions({
  historyCanGoBack,
  itemView,
  model,
  openStructuredDocumentGrid,
  triggerUpload,
}: {
  historyCanGoBack: boolean;
  itemView: Pick<
    Parameters<typeof useExplorerItemViewToolbarAction>[0],
    "cycleView" | "nextView"
  >;
  model: ExplorerModel;
  openStructuredDocumentGrid: () => void;
  triggerUpload: (containerId: string) => void;
}): ReactNode {
  const route = model.routeState.route;
  const activeContainerId = model.selection.activeContainerId;
  const selectedDocument = model.selection.selectedDocument;
  // Selecting a document row synchronously routes to "document-selection" but
  // selectedDocument stays undefined until its summary async-loads into
  // documentSummaries. During that gap the route already carries the ids, so
  // source them from it — otherwise the document toolbar registers no actions
  // (see showDocumentToolbar) and the bar goes empty mid-selection.
  const selectedDocumentId =
    selectedDocument?.id ??
    (route.view === "document-selection" ? route.localId : null);
  const selectedDocumentContainerId =
    selectedDocument?.containerId ??
    (route.view === "document-selection" ? route.containerId : null);
  // Any container listing, the Recovery collection included, can switch how
  // its items are drawn; the rest of the container toolbar skips Recovery.
  const showItemList =
    route.view === "selection" &&
    activeContainerId !== null &&
    selectedDocument === undefined;
  const containerToolbarId =
    showItemList && !isExplorerOrphanedDocumentsId(activeContainerId)
      ? activeContainerId
      : null;
  // A selected document shows its toolbar — including the pending window
  // before its summary loads, so the bar never empties between a container
  // selection and the document resolving.
  const showDocumentToolbar =
    (selectedDocument !== undefined || route.view === "document-selection") &&
    route.view !== "document-info" &&
    route.view !== "document-history";

  useExplorerRoutedBackAction({ historyCanGoBack, model, route });
  useExplorerHubToolbarActions({ model, route });
  useExplorerItemViewToolbarAction({ ...itemView, show: showItemList });

  return (
    <>
      {containerToolbarId === null ? null : (
        <ExplorerContainerToolbar
          containerId={containerToolbarId}
          model={model}
          openStructuredDocumentGrid={openStructuredDocumentGrid}
          triggerUpload={triggerUpload}
        />
      )}
      {showDocumentToolbar ? (
        <ExplorerDocumentToolbar
          containerId={selectedDocumentContainerId}
          documentId={selectedDocumentId}
          model={model}
        />
      ) : null}
    </>
  );
}

// The open folder's toolbar actions. System folders hide what their rules
// forbid; ordinary folders grey theirs while permissions load.
function ExplorerContainerToolbar(params: {
  containerId: string;
  model: ExplorerModel;
  openStructuredDocumentGrid: () => void;
  triggerUpload: (containerId: string) => void;
}) {
  const { model } = params;
  const actions = getExplorerContainerActions(
    model.isActiveContactsContainer ? "contacts" : "standard",
    "toolbar",
    {
      capabilities: {
        createChild: model.canCreateChildInActiveContainer,
        createContact: model.canCreateContactInActiveContainer,
        createDocument: model.canCreateStructuredDocumentInActiveContainer,
        upload: model.canUploadToActiveContainer,
      },
      run: {
        createChild: (id) => model.modalState.openCreateChildModal(id),
        newContact: (id) => model.openInlineDocument(id, "contact"),
        newDocument: () => params.openStructuredDocumentGrid(),
        upload: (id) => params.triggerUpload(id),
      },
    },
  );
  return (
    <ExplorerActionToolbar
      actions={actions}
      disabled={!model.explorer.ready}
      hideUnavailable={model.activeContainerHasRules}
      idPrefix="explorer-container"
      target={params.containerId}
    />
  );
}

// The selected document's toolbar actions. Those that need no capability
// (History) stay visible, greyed, while the selection resolves, so the bar
// does not shift when the document loads; the rest hide until performable —
// "if you can't do it, you can't see it". Link's capability needs a target, so
// it stays absent until a brand-new note syncs, while Move remains available
// for offline notes because it only relocates the local containerId.
function ExplorerDocumentToolbar(params: {
  containerId: string | null;
  documentId: string | null;
  model: ExplorerModel;
}) {
  const { containerId, documentId, model } = params;
  const actions = getExplorerDocumentActions(
    getExplorerDocumentKind(containerId),
    "toolbar",
    {
      capabilities: {
        link: model.canLinkSelectedDocument,
        move: model.canMoveSelectedDocument,
      },
      run: {
        history: (target) =>
          model.routeState.openDocumentHistoryRoute(
            target.localId,
            target.containerId,
          ),
        link: (target) =>
          model.modalState.openLinkDocumentModal(target.localId),
        move: (target) =>
          model.modalState.openMoveDocumentModal(target.localId),
      },
    },
  );
  return (
    <ExplorerActionToolbar
      actions={actions}
      disabled={false}
      hideUnavailable
      idPrefix="explorer-document"
      target={
        containerId !== null && documentId !== null
          ? { containerId, localId: documentId }
          : null
      }
    />
  );
}

function useExplorerRoutedBackAction({
  historyCanGoBack,
  model,
  route,
}: {
  historyCanGoBack: boolean;
  model: ExplorerModel;
  route: ExplorerModel["routeState"]["route"];
}) {
  const { infoNavigation } = model.routeState;
  const ownsDetailBack = chromeOwnsRouteBackedDetailBack({ historyCanGoBack });
  const backAction = useMemo(() => {
    // Every branch below is route-backed, so wherever the host offers a Back
    // affordance it already walks out of them — and overriding that pop with a
    // route push strands Back between two entries. See
    // {@link chromeOwnsRouteBackedDetailBack}.
    if (!ownsDetailBack) {
      return null;
    }

    if (infoNavigation.place.rowKey !== null) {
      return {
        label: EXPLORER_LABELS.infoRowDetailBackAction,
        onBack: infoNavigation.closeInfoRow,
      };
    }

    // Each exit REPLACES the dead-end route it leaves. This branch only runs
    // when the host has no history entry to pop, so pushing the parent would
    // create exactly one entry — and Back would then alternate between the two
    // routes forever, the loop this gate exists to prevent.
    switch (route.view) {
      case "document-info":
        return {
          label: EXPLORER_LABELS.documentInfoBackAction,
          onBack: () => {
            // The projection-aware path, not the raw route action: it resolves
            // a deleted document back to its container and activates a linked
            // one.
            model.selectDocumentProjection(route.localId, route.containerId, {
              replace: true,
            });
          },
        };
      case "document-history":
        return {
          label: EXPLORER_LABELS.documentHistoryBackAction,
          onBack: () => {
            model.selectDocumentProjection(route.localId, route.containerId, {
              replace: true,
            });
          },
        };
      case "sync-lane-detail":
        return {
          label: EXPLORER_LABELS.syncLanesBackToListAction,
          onBack: () => model.routeState.openSyncLanesRoute({ replace: true }),
        };
      case "write-queue-entry":
        return {
          label: EXPLORER_LABELS.outgoingBackAction,
          onBack: () => model.routeState.openOutgoingRoute({ replace: true }),
        };
      case "sync-lanes":
      case "outgoing":
      case "incoming":
        return {
          label: EXPLORER_LABELS.syncLanesBackAction,
          onBack: () => model.routeState.showSelectionRoute({ replace: true }),
        };
      // A blob opened with no history behind it falls back to the origin
      // navigation maintained by useExplorerRoute, which returns an
      // attachment-opened blob to its source document.
      case "blob-browser":
        return {
          label: EXPLORER_LABELS.blobBrowserBackAction,
          onBack: model.routeState.navigateBackFromBlobBrowser,
        };
      // Container-info, new-structured-document, and open documents no longer
      // surface a "Back to Container" action; selecting a container in the
      // sidebar returns to it.
      default:
        return null;
    }
  }, [
    infoNavigation,
    model.routeState.navigateBackFromBlobBrowser,
    model.routeState.openOutgoingRoute,
    model.routeState.openSyncLanesRoute,
    model.routeState.showSelectionRoute,
    model.selectDocumentProjection,
    ownsDetailBack,
    route,
  ]);

  useMiniAppDetailBackAction(backAction);
}
