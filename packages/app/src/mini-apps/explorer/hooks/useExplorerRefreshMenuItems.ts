import {
  useWindowFileMenuItem,
  useWindowRefreshMenuItem,
} from "@tearleads/windowing";
import { EXPLORER_LABELS } from "../labels";

/**
 * Explorer's Refresh and, while Sync Lanes is shown, its Rebuild repair.
 * Refresh catches up as a reconnect does, so it costs one tree crawl when
 * nothing moved. Rebuild lists and revalidates everything, at a cost that
 * grows with the account, so it sits with the sync diagnostics instead of
 * beside Refresh. Both share one run, so neither starts while either runs.
 */
export function useExplorerRefreshMenuItems(input: {
  readonly onCancel: () => void;
  readonly onRebuild: () => Promise<boolean>;
  readonly onRefresh: () => Promise<boolean>;
  readonly ready: boolean;
  readonly refreshing: boolean;
  readonly showRebuild: boolean;
}): void {
  const disabled = !input.ready || input.refreshing;
  useWindowRefreshMenuItem({
    disabled,
    onCancel: input.onCancel,
    onRefresh: input.onRefresh,
    priority: 100,
    refreshing: input.refreshing,
  });
  useWindowFileMenuItem(
    input.showRebuild
      ? {
          disabled,
          id: "explorer-rebuild-sync-state",
          label: EXPLORER_LABELS.syncLanesRebuildAction,
          onClick: input.onRebuild,
          priority: 130,
        }
      : null,
  );
}
