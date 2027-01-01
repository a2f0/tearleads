import { isContainerUnderTrash } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import { useExplorerDocumentFindHandoff } from "../search/useExplorerDocumentFindHandoff";
import { ExplorerFolderStatus } from "../shared/ExplorerFolderStatus";
import { ExplorerNewStructuredDocumentRoutePanel } from "./document/ExplorerNewStructuredDocumentPanel";
import { isExplorerDocumentViewRoute } from "./ExplorerDocumentRouteDetail";
import {
  type ExplorerDetailPanelProps,
  type ExplorerDetailRouteViewParams,
  isExplorerSectionsRoute,
  renderExplorerContainerInfoDetail,
  renderExplorerDocumentViewDetail,
  renderExplorerSectionsDetail,
  renderExplorerSelectedDocumentDetail,
  renderExplorerSelectedNodeDetail,
} from "./row-detail/ExplorerDetailRouteViews";
import { useExplorerDetailAutoFocus } from "./useExplorerDetailAutoFocus";

export type { ExplorerDetailPanelProps };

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
  const findHandoff = useExplorerDocumentFindHandoff(
    params.selectedDocument?.id ?? null,
  );

  return renderExplorerRouteDetail({
    ...params,
    ...autoFocus,
    ...findHandoff,
    isContainerReadOnly: (containerId) =>
      isContainerReadOnly(params, containerId),
  });
}

function renderExplorerRouteDetail(params: ExplorerDetailRouteViewParams) {
  const { route, selectedDocument, selectedNode } = params;

  // The Sync toolbar action and diagnostics deep links render the full-screen
  // Explorer diagnostics hub in the main pane (the folder tree stays in the
  // sidebar so a container is always one click away). A blob pick in flight
  // renders the hub's bare Blob Browser (the hub hides its tabs mid-pick).
  if (isExplorerSectionsRoute(route)) {
    return renderExplorerSectionsDetail(params, route);
  }

  if (route.view === "container-info") {
    return renderExplorerContainerInfoDetail(params, route.containerId);
  }

  if (isExplorerDocumentViewRoute(route)) {
    return renderExplorerDocumentViewDetail(params, route);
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
    return renderExplorerSelectedDocumentDetail(params, selectedDocument);
  }

  if (selectedNode) {
    return renderExplorerSelectedNodeDetail(params, selectedNode);
  }

  return <ExplorerFolderStatus state={params.folderState} />;
}
