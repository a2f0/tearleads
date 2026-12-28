import type { DocumentSummary } from "@tearleads/client-sdk";
import { useMiniAppRouteSegments } from "@tearleads/windowing";
import { useMemo } from "react";
import type { DocumentRowNavigation } from "../../../../document-types/shared/DocumentRowPlace";
import { chromeOwnsRouteBackedDetailBack } from "../../../../navigation/routeBackedDetailBack";
import { explorerDocumentRouteContainerId } from "../../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../../labels";
import type { ExplorerRoute, ExplorerRouteSetter } from "../../routes";

export type RoutedDocument = Pick<DocumentSummary, "containerId" | "id">;

/** Where Explorer is, and how to go elsewhere. */
export interface ExplorerRouting {
  readonly route: ExplorerRoute;
  readonly setRoute: ExplorerRouteSetter;
}

/** The open document's open row, which the document's route names. */
export function useExplorerDocumentRows(
  params: ExplorerRouting & { document: RoutedDocument },
): DocumentRowNavigation {
  const { document, route, setRoute } = params;
  const { canGoBack } = useMiniAppRouteSegments("explorer");
  const localId = document.id;
  const documentRoute =
    route.view === "document-selection" && route.localId === localId
      ? route
      : null;
  // The folder the document was opened from, which may be one it is linked to.
  const containerId =
    documentRoute?.containerId ??
    explorerDocumentRouteContainerId(document.containerId);
  const openRowId = documentRoute?.rowId ?? null;
  const backLabel = chromeOwnsRouteBackedDetailBack({
    historyCanGoBack: canGoBack,
  })
    ? EXPLORER_LABELS.documentInfoBackAction
    : null;

  return useMemo(() => {
    const documentPlace = {
      containerId,
      localId,
      view: "document-selection",
    } as const;
    return {
      backLabel,
      // Replaced, so that Back does not then lead into the row again.
      closeRow: () => setRoute(documentPlace, localId, { replace: true }),
      openRow: (rowId) => setRoute({ ...documentPlace, rowId }, localId),
      openRowId,
    };
  }, [backLabel, containerId, localId, openRowId, setRoute]);
}
