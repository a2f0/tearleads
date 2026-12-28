import {
  useMiniAppRouteSegments,
  useMiniAppRouteState,
} from "@tearleads/windowing";
import { useCallback, useMemo, useState } from "react";
import { useMiniAppDetailBackAction } from "../../../components/mini-app/useMiniAppDetailBackAction";
import { chromeOwnsRouteBackedDetailBack } from "../../../navigation/routeBackedDetailBack";
import { CALENDAR_LABELS } from "../labels";
import {
  type CalendarItemPlace,
  type CalendarRoute,
  DEFAULT_CALENDAR_ROUTE,
  formatCalendarRouteSegments,
  parseCalendarRouteSegments,
} from "../routes";

/** The item open in Calendar's pane, which its path names. */
export function useCalendarItemRoute() {
  const [localRoute, setLocalRoute] = useState<CalendarRoute>(
    DEFAULT_CALENDAR_ROUTE,
  );
  const { canGoBack } = useMiniAppRouteSegments("calendar");
  const { route, setRoute } = useMiniAppRouteState({
    appId: "calendar",
    formatRouteSegments: formatCalendarRouteSegments,
    localRoute,
    parseRouteSegments: parseCalendarRouteSegments,
    setLocalRoute,
  });
  const openItemPlace = useCallback(
    (place: CalendarItemPlace) => setRoute({ place, view: "item" }),
    [setRoute],
  );
  /** Replaced, so that Back does not then lead into the item again. */
  const closeItem = useCallback(
    () => setRoute(DEFAULT_CALENDAR_ROUTE, { replace: true }),
    [setRoute],
  );
  /** Pushed: the reader chose other dates, and Back returns to the item. */
  const leaveItem = useCallback(
    () => setRoute(DEFAULT_CALENDAR_ROUTE),
    [setRoute],
  );
  const itemPlace = route.view === "item" ? route.place : null;
  const ownsBack =
    itemPlace !== null &&
    chromeOwnsRouteBackedDetailBack({ historyCanGoBack: canGoBack });
  useMiniAppDetailBackAction(
    useMemo(
      () =>
        ownsBack
          ? { label: CALENDAR_LABELS.itemBackAction, onBack: closeItem }
          : null,
      [closeItem, ownsBack],
    ),
  );

  return { closeItem, itemPlace, leaveItem, openItemPlace };
}
