import type {
  DomainScope,
  DomainSyncSnapshot,
  SyncLaneSnapshot,
} from "@tearleads/client-sdk";

/**
 * Identifies the exact completed state a lane was in when the user cleared it.
 * Checking `registrationIndex` alongside `runCount` and timestamps ensures an
 * evicted observational upload lane recreated with the same key reappears as
 * new work, and including `lastActionAt` fails safe so any later lane activity
 * brings the row back.
 */
export interface SyncLaneCompletionWatermark {
  readonly lastActionAt: string;
  readonly lastCompletedAt: string | null;
  readonly registrationIndex: number;
  readonly runCount: number;
}

export type DismissedSyncLanesMap = ReadonlyMap<
  string,
  SyncLaneCompletionWatermark
>;

/**
 * Per-scope record of completed sync lanes cleared from the Sync Lanes tab.
 *
 * Clearing never removes lanes from the SDK's `DomainSyncCoordinator`: live
 * `SyncLane` handles close over their `SyncLaneState`, manual Refresh iterates
 * registered pump lanes, and internal SDK waiters read `coordinator.getSnapshot().lanes`.
 * Recording a completion watermark here keeps scheduling intact while letting
 * any cleared lane reappear the moment it is requested, runs, or completes again.
 */
export interface ExplorerDismissedSyncLanes {
  /**
   * Records every currently complete lane from the coordinator's full snapshot
   * and prunes watermarks for lanes that are no longer at their cleared state.
   */
  dismissCompleted: (lanes: ReadonlyArray<SyncLaneSnapshot>) => void;
  getSnapshot: () => DismissedSyncLanesMap;
  subscribe: (listener: () => void) => () => void;
}

const EMPTY_DISMISSED: DismissedSyncLanesMap = new Map();

function createWatermark(lane: SyncLaneSnapshot): SyncLaneCompletionWatermark {
  return {
    lastActionAt: lane.lastActionAt,
    lastCompletedAt: lane.lastCompletedAt,
    registrationIndex: lane.registrationIndex,
    runCount: lane.runCount,
  };
}

function matchesWatermark(
  lane: SyncLaneSnapshot,
  watermark: SyncLaneCompletionWatermark,
): boolean {
  return (
    lane.status === "complete" &&
    lane.registrationIndex === watermark.registrationIndex &&
    lane.runCount === watermark.runCount &&
    lane.lastCompletedAt === watermark.lastCompletedAt &&
    lane.lastActionAt === watermark.lastActionAt
  );
}

/**
 * Omits lanes that are still complete at their cleared watermark, keeping the
 * original snapshot reference when nothing is filtered out.
 */
export function filterDismissedSyncLanes(
  snapshot: DomainSyncSnapshot,
  dismissed: DismissedSyncLanesMap,
): DomainSyncSnapshot {
  if (dismissed.size === 0) return snapshot;
  const visibleLanes = snapshot.lanes.filter((lane) => {
    const watermark = dismissed.get(lane.key);
    return watermark === undefined || !matchesWatermark(lane, watermark);
  });
  if (visibleLanes.length === snapshot.lanes.length) return snapshot;
  return {
    ...snapshot,
    lanes: visibleLanes,
  };
}

function createExplorerDismissedSyncLanes(): ExplorerDismissedSyncLanes {
  const listeners = new Set<() => void>();
  let current: DismissedSyncLanesMap = EMPTY_DISMISSED;

  return {
    dismissCompleted(lanes) {
      const next = new Map<string, SyncLaneCompletionWatermark>();
      let changed = false;
      for (const lane of lanes) {
        if (lane.status !== "complete") continue;
        const existing = current.get(lane.key);
        if (existing !== undefined && matchesWatermark(lane, existing)) {
          next.set(lane.key, existing);
        } else {
          next.set(lane.key, createWatermark(lane));
          changed = true;
        }
      }
      if (!changed && next.size === current.size) {
        return;
      }
      current = next.size === 0 ? EMPTY_DISMISSED : next;
      for (const listener of [...listeners]) {
        listener();
      }
    },
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// Kept for the domain scope's lifetime, matching ExplorerUploadHistory and the
// SDK's download history and sync coordinator.
const dismissedByScope = new WeakMap<DomainScope, ExplorerDismissedSyncLanes>();

export function getOrCreateExplorerDismissedSyncLanes(
  domainScope: DomainScope,
): ExplorerDismissedSyncLanes {
  const existing = dismissedByScope.get(domainScope);
  if (existing) return existing;
  const created = createExplorerDismissedSyncLanes();
  dismissedByScope.set(domainScope, created);
  return created;
}
