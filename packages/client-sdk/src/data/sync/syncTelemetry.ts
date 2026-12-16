export type SyncLanePhase = "structural" | "document" | "blob";
export type SyncLaneStatus =
  | "idle"
  | "queued"
  | "running"
  | "complete"
  | "error";
export type SyncLaneLastAction =
  | "registered"
  | "requested"
  | "started"
  | "completed"
  | "failed";

/**
 * Fine-grained progress for lanes that expose it (currently multipart blob
 * uploads). Coarse status lanes leave this null and fall back to the
 * status-keyed progress bar in the visualizer.
 */
export interface SyncLaneProgress {
  bytesTotal: number;
  bytesUploaded: number;
  partsCompleted: number;
  partsTotal: number;
}

/**
 * Monotonic durations of a lane's settled runs. A run abandoned by its
 * watchdog is counted when it finally settles, with its real duration; the
 * watchdog verdict itself records none, since the run had not finished.
 */
export interface SyncLaneRunDurations {
  count: number;
  lastMs: number;
  maxMs: number;
  totalMs: number;
}

export interface SyncLaneSnapshot {
  /** Storage key used to open the associated blob, when this is a blob lane. */
  blobStorageKey: string | null;
  errorCount: number;
  key: string;
  label: string;
  lastAction: SyncLaneLastAction;
  lastActionAt: string;
  lastCompletedAt: string | null;
  lastError: string | null;
  lastFailedAt: string | null;
  lastRequestedAt: string | null;
  lastStartedAt: string | null;
  phase: SyncLanePhase;
  progress: SyncLaneProgress | null;
  registrationIndex: number;
  requestCount: number;
  requested: boolean;
  runAbandoned: boolean;
  runCount: number;
  /** Null until a run settles. */
  runDurations: SyncLaneRunDurations | null;
  running: boolean;
  status: SyncLaneStatus;
}

export interface DomainSyncSnapshot {
  hasPendingWork: boolean;
  lanes: ReadonlyArray<SyncLaneSnapshot>;
  pumpActive: boolean;
  updatedAt: string;
}
