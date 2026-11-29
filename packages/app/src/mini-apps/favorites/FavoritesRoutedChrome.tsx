import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import type { MiniAppItemView } from "../../components/mini-app/item-view/miniAppItemView";
import {
  type MiniAppItemViewSwitchLabels,
  useMiniAppItemViewToolbarAction,
} from "../../components/mini-app/item-view/useMiniAppItemViewToolbarAction";
import { FAVORITES_LABELS } from "./labels";

const FAVORITES_ITEM_VIEW_SWITCH_LABELS: MiniAppItemViewSwitchLabels = {
  grid: FAVORITES_LABELS.itemViewSwitchToGrid,
  "large-rows": FAVORITES_LABELS.itemViewSwitchToLargeRows,
  rows: FAVORITES_LABELS.itemViewSwitchToRows,
};

export function useFavoritesRoutedChromeActions(params: {
  readonly cycleView: () => void;
  readonly isRefreshing: boolean;
  readonly nextView: MiniAppItemView;
  readonly onRefresh: () => void;
}) {
  useMiniAppItemViewToolbarAction({
    cycleView: params.cycleView,
    id: "favorites-item-view",
    labels: FAVORITES_ITEM_VIEW_SWITCH_LABELS,
    nextView: params.nextView,
    priority: 75,
    show: true,
  });

  useWindowRefreshMenuItem({
    disabled: params.isRefreshing,
    onRefresh: params.onRefresh,
    priority: 100,
    refreshing: params.isRefreshing,
  });
}
