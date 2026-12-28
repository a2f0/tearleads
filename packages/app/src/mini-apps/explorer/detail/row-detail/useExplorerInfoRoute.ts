import { useMemo } from "react";
import type { ExplorerInfoNavigation } from "../../model/explorerInfoPlace";
import {
  type ExplorerRoute,
  type ExplorerRouteSetter,
  moveExplorerInfoRoute,
  readExplorerInfoPlace,
} from "../../routes";

/** Moves about the open page of tabs: Get Info, or a sync lane. */
export function useExplorerInfoRoute(
  route: ExplorerRoute,
  setRoute: ExplorerRouteSetter,
): ExplorerInfoNavigation {
  return useMemo(() => {
    const place = readExplorerInfoPlace(route);
    const move = (
      nextPlace: ExplorerInfoNavigation["place"],
      replace: boolean,
    ) =>
      setRoute(moveExplorerInfoRoute(route, nextPlace), undefined, { replace });

    return {
      // Replaced, so that Back does not then lead into the row again.
      closeInfoRow: () => move({ rowKey: null, tab: place.tab }, true),
      openInfoRow: (rowKey) => move({ rowKey, tab: place.tab }, false),
      place,
      selectInfoTab: (tab) => {
        if (tab !== place.tab || place.rowKey !== null) {
          // Back leaves the page instead of retracing its tabs. Leaving an
          // open row is a step of its own, which Back returns from.
          move({ rowKey: null, tab }, place.rowKey === null);
        }
      },
    };
  }, [route, setRoute]);
}
