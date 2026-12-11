import {
  useWindowRefreshMenuItem,
  useWindowTitleBarAction,
} from "@tearleads/windowing";
import { useMemo } from "react";
import { WrenchIcon } from "../../../components/icons/themedIcons";
import { EXPLORER_LABELS } from "../labels";

// Module-level icon element: the title-bar registry compares registered
// actions structurally, so a stable element keeps an unchanged action from
// re-registering across renders.
const REBUILD_ICON = <WrenchIcon aria-hidden size={18} />;

/** Right of Clear Completed (100), left of the hub's navigation (50/60). */
const REBUILD_ACTION_PRIORITY = 90;

/** Explorer's Refresh when idle: below the Sync Lanes panel's own (200). */
const REFRESH_PRIORITY = 100;

/**
 * While a run is active, Explorer's Refresh outranks the Sync Lanes panel's,
 * so every view, Sync Lanes included, shows the run's progress and Cancel.
 */
const RUNNING_REFRESH_PRIORITY = 300;

/**
 * Explorer's Refresh and, while Sync Lanes is shown, its Rebuild repair.
 * Refresh catches up as a reconnect does, so it costs one tree crawl when
 * nothing moved. Rebuild lists and revalidates everything, at a cost that
 * grows with the account, so it sits with the sync diagnostics instead of
 * beside Refresh. It is a toolbar action, which the windowed and the routed
 * shells both draw. Both share one run, so neither starts while either runs.
 */
export function useExplorerRefreshMenuItems(input: {
  readonly onCancel: () => void;
  readonly onRebuild: () => Promise<boolean>;
  readonly onRefresh: () => Promise<boolean>;
  readonly ready: boolean;
  readonly refreshing: boolean;
  readonly showRebuild: boolean;
}): void {
  const { onRebuild, refreshing, showRebuild } = input;
  const disabled = !input.ready || refreshing;
  useWindowRefreshMenuItem({
    disabled,
    onCancel: input.onCancel,
    onRefresh: input.onRefresh,
    priority: refreshing ? RUNNING_REFRESH_PRIORITY : REFRESH_PRIORITY,
    refreshing,
  });
  useWindowTitleBarAction(
    useMemo(
      () =>
        showRebuild
          ? {
              disabled,
              icon: REBUILD_ICON,
              id: "explorer-rebuild-sync-state",
              label: EXPLORER_LABELS.syncLanesRebuildAction,
              onClick: onRebuild,
              priority: REBUILD_ACTION_PRIORITY,
            }
          : null,
      [disabled, onRebuild, showRebuild],
    ),
  );
}
