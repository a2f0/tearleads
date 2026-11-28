import type { MiniAppItemView } from "../../components/mini-app/item-view/miniAppItemView";
import {
  type MiniAppItemViewSwitchLabels,
  useMiniAppItemViewToolbarAction,
} from "../../components/mini-app/item-view/useMiniAppItemViewToolbarAction";
import { SEARCH_LABELS } from "./labels";

const SEARCH_ITEM_VIEW_SWITCH_LABELS: MiniAppItemViewSwitchLabels = {
  grid: SEARCH_LABELS.itemViewSwitchToGrid,
  "large-rows": SEARCH_LABELS.itemViewSwitchToLargeRows,
  rows: SEARCH_LABELS.itemViewSwitchToRows,
};

export function useSearchRoutedChromeActions(params: {
  readonly cycleView: () => void;
  readonly nextView: MiniAppItemView;
  readonly showItemViewSwitch: boolean;
}) {
  useMiniAppItemViewToolbarAction({
    cycleView: params.cycleView,
    id: "search-item-view",
    labels: SEARCH_ITEM_VIEW_SWITCH_LABELS,
    nextView: params.nextView,
    priority: 75,
    show: params.showItemViewSwitch,
  });
}
