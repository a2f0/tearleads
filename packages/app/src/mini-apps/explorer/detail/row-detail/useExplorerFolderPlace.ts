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
  const place = route.view === "selection" ? route.folderPlace : undefined;
  const openRowId = place?.view === "row" ? place.rowId : null;
  const showContents = place?.view === "contents";
  const backLabel = chromeOwnsRouteBackedDetailBack({
    historyCanGoBack: canGoBack,
  })
    ? EXPLORER_LABELS.documentInfoBackAction
    : null;

  return useMemo(() => {
    const show = (
      folderPlace?: ExplorerFolderPlace,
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
        closeRow: () => show(undefined, { replace: true }),
        openRow: (rowId) => show({ rowId, view: "row" }),
        openRowId,
      },
      // A switch between two views of the folder, as between tabs.
      setShowContents: (contents) =>
        show(contents ? { view: "contents" } : undefined, { replace: true }),
      showContents,
    };
  }, [backLabel, folderId, openRowId, setRoute, showContents]);
}
