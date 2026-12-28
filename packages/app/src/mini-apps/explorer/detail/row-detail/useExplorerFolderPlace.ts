import { useMiniAppRouteSegments } from "@tearleads/windowing";
import { useMemo } from "react";
import type { ContainerDocumentPlace } from "../../../../document-types/container-views/ContainerDocumentView";
import { chromeOwnsRouteBackedDetailBack } from "../../../../navigation/routeBackedDetailBack";
import { EXPLORER_LABELS } from "../../labels";
import {
  DEFAULT_EXPLORER_ROUTE,
  type ExplorerFolderPlace,
  type ExplorerRouteNavigationOptions,
} from "../../routes";
import type { ExplorerRouting } from "./useExplorerDocumentRows";

/** What a folder with a document of its own shows, which its route names. */
export function useExplorerFolderPlace(
  params: ExplorerRouting & { folderId: string },
): ContainerDocumentPlace {
  const { folderId, route, setRoute } = params;
  const { canGoBack } = useMiniAppRouteSegments("explorer");
  const routePlace = route.view === "selection" ? route.folderPlace : undefined;
  // Explorer can be on another folder than its route names, as it opens.
  const place = routePlace?.containerId === folderId ? routePlace : undefined;
  const openRowId = place?.view === "row" ? place.rowId : null;
  const showContents = place?.view === "contents";
  const backLabel = chromeOwnsRouteBackedDetailBack({
    historyCanGoBack: canGoBack,
  })
    ? EXPLORER_LABELS.documentInfoBackAction
    : null;

  return useMemo(() => {
    const show = (
      folderPlace: ExplorerFolderPlace | null,
      options?: ExplorerRouteNavigationOptions,
    ) =>
      setRoute(
        folderPlace
          ? { folderPlace, view: "selection" }
          : DEFAULT_EXPLORER_ROUTE,
        folderId,
        options,
      );
    return {
      rows: {
        backLabel,
        // Replaced, so that Back does not then lead into the row again.
        closeRow: () => show(null, { replace: true }),
        openRow: (rowId) => show({ containerId: folderId, rowId, view: "row" }),
        openRowId,
      },
      setShowContents: (contents) => {
        if (contents !== showContents || openRowId !== null) {
          // Back leaves the folder instead of retracing its views. Leaving an
          // open row is a step of its own, which Back returns from.
          show(contents ? { containerId: folderId, view: "contents" } : null, {
            replace: openRowId === null,
          });
        }
      },
      showContents,
    };
  }, [backLabel, folderId, openRowId, setRoute, showContents]);
}
