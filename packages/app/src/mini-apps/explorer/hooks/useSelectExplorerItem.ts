import { type RefObject, useCallback } from "react";
import {
  DEFAULT_EXPLORER_ROUTE,
  type ExplorerRoute,
  type ExplorerRouteNavigationOptions,
  type ExplorerRouteSetter,
  readExplorerContentsFolderId,
} from "../routes";

export function useSelectExplorerItem(params: {
  routeRef: RefObject<ExplorerRoute>;
  setRoute: ExplorerRouteSetter;
  setSelectedId: (id: string | null) => void;
}) {
  const { routeRef, setRoute, setSelectedId } = params;
  return useCallback(
    (id: string | null, options: ExplorerRouteNavigationOptions = {}) => {
      setSelectedId(id);
      // A folder's own menu selects it again, which leaves its contents open.
      if (
        id === null ||
        id !== readExplorerContentsFolderId(routeRef.current)
      ) {
        setRoute(DEFAULT_EXPLORER_ROUTE, id, options);
      }
    },
    [routeRef, setRoute, setSelectedId],
  );
}
