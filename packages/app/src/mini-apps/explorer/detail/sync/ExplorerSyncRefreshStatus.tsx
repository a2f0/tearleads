import {
  MiniAppButton,
  MiniAppStatus,
} from "../../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../../labels";

/** Explorer's refresh run, as the diagnostics hub shows it. */
export interface ExplorerRefreshRunStatus {
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly refreshing: boolean;
}

/**
 * Explorer's run in the Sync tab, where Rebuild Sync State is offered. The
 * Sync Lanes panel's own Refresh holds the toolbar there, so without this
 * the run's progress, its Cancel and its failure would show only in a
 * folder view.
 */
export function ExplorerSyncRefreshStatus({
  run,
}: {
  readonly run: ExplorerRefreshRunStatus;
}) {
  if (run.refreshing) {
    return (
      <MiniAppStatus busy className="explorer-sync-refresh-status">
        {EXPLORER_LABELS.syncLanesRefreshRunning}
        <MiniAppButton onClick={run.onCancel} type="button">
          {EXPLORER_LABELS.syncLanesCancelRefresh}
        </MiniAppButton>
      </MiniAppStatus>
    );
  }
  if (run.error) {
    return (
      <MiniAppStatus className="explorer-sync-refresh-status" tone="error">
        {run.error}
      </MiniAppStatus>
    );
  }
  return null;
}
