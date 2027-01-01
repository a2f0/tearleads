import type {
  SyncLaneLastAction,
  SyncLanePhase,
  SyncLaneSnapshot,
  SyncLaneStatus,
} from "@tearleads/client-sdk";
import { formatDurationMs } from "../../../../utils/formatDurationMs";
import { EXPLORER_LABELS } from "../../labels";

/**
 * Which lanes the Sync Lanes list shows, driven by the overview metrics above
 * it. `null` is the "Registered" tile: its count is every registered lane, so
 * selecting it is the natural "show everything" reset.
 */
export type SyncLaneFilter = SyncLaneStatus | null;

const SYNC_LANE_PROGRESS_BY_STATUS: Record<SyncLaneStatus, number> = {
  complete: 100,
  error: 100,
  idle: 0,
  queued: 25,
  running: 65,
};

export function getExplorerSyncLaneProgress(status: SyncLaneStatus): number {
  return SYNC_LANE_PROGRESS_BY_STATUS[status];
}

const SYNC_LANE_STATUS_LABELS: Record<SyncLaneStatus, string> = {
  complete: EXPLORER_LABELS.syncLanesStatusComplete,
  error: EXPLORER_LABELS.syncLanesStatusError,
  queued: EXPLORER_LABELS.syncLanesStatusQueued,
  running: EXPLORER_LABELS.syncLanesStatusRunning,
  idle: EXPLORER_LABELS.syncLanesStatusIdle,
};

export function getExplorerSyncLaneStatusLabel(status: SyncLaneStatus): string {
  return SYNC_LANE_STATUS_LABELS[status];
}

const SYNC_LANE_PHASE_LABELS: Record<SyncLanePhase, string> = {
  structural: EXPLORER_LABELS.syncLanesStructuralPhase,
  blob: EXPLORER_LABELS.syncLanesBlobPhase,
  document: EXPLORER_LABELS.syncLanesDocumentPhase,
};

export function getSyncLanePhaseLabel(phase: SyncLanePhase): string {
  return SYNC_LANE_PHASE_LABELS[phase];
}

const SYNC_LANE_LAST_ACTION_LABELS: Record<SyncLaneLastAction, string> = {
  completed: EXPLORER_LABELS.syncLanesLastActionCompleted,
  failed: EXPLORER_LABELS.syncLanesLastActionFailed,
  registered: EXPLORER_LABELS.syncLanesLastActionRegistered,
  requested: EXPLORER_LABELS.syncLanesLastActionRequested,
  started: EXPLORER_LABELS.syncLanesLastActionStarted,
};

export function getSyncLaneLastActionLabel(action: SyncLaneLastAction): string {
  return SYNC_LANE_LAST_ACTION_LABELS[action];
}

export function getExplorerSyncLaneProgressPercent(
  lane: SyncLaneSnapshot,
): number {
  if (lane.progress && lane.progress.bytesTotal > 0) {
    const ratio = lane.progress.bytesUploaded / lane.progress.bytesTotal;
    return Math.max(0, Math.min(100, Math.round(ratio * 100)));
  }

  return getExplorerSyncLaneProgress(lane.status);
}

export function filterSyncLanes(
  lanes: ReadonlyArray<SyncLaneSnapshot>,
  filter: SyncLaneFilter,
): ReadonlyArray<SyncLaneSnapshot> {
  return filter === null
    ? lanes
    : lanes.filter((lane) => lane.status === filter);
}

type SyncLaneRunDurations = NonNullable<SyncLaneSnapshot["runDurations"]>;

/** A dash until the lane has a settled run to measure. */
export function formatSyncLaneRunDuration(
  lane: SyncLaneSnapshot,
  select: (durations: SyncLaneRunDurations) => number,
): string {
  return lane.runDurations
    ? formatDurationMs(select(lane.runDurations))
    : EXPLORER_LABELS.syncLanesNoRunDuration;
}

export function formatExplorerSyncLaneBoolean(value: boolean): string {
  return value
    ? EXPLORER_LABELS.syncLanesBooleanYes
    : EXPLORER_LABELS.syncLanesBooleanNo;
}

// Lane keys carry an opaque per-lane suffix (`documents:<localId>`,
// `blob-upload:<slotId>`) that is far too long for the list column and, with
// `overflow-wrap: anywhere`, collapses to one-character-per-line vertical text.
// The list only needs to identify a lane by category — the full label and key
// stay in the lane-detail view (and this cell's tooltip) — so roll the key's
// prefix up to a short, stable name and drop the suffix entirely.
export function getSyncLaneCompactLabel(lane: SyncLaneSnapshot): string {
  const prefix = lane.key.split(":", 1)[0];
  switch (prefix) {
    case "documents":
      return EXPLORER_LABELS.syncLanesCompactDocument;
    case "blob-upload":
      return EXPLORER_LABELS.syncLanesCompactBlobUpload;
    case "reconciliation":
      return EXPLORER_LABELS.syncLanesCompactReconciliation;
    case "container-contents":
      return EXPLORER_LABELS.syncLanesCompactContainerContents;
    default:
      // An unrecognized lane keeps its human label; the cell clamps it with an
      // ellipsis so a stray long key still cannot widen the column.
      return lane.label;
  }
}
