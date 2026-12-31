import type {
  DomainSyncSnapshot,
  EngineWasmSyncStatus,
  SyncLaneLastAction,
  SyncLaneSnapshot,
  SyncLaneStatus,
} from "@tearleads/client-sdk";
import { isEngineSyncRetrying } from "@tearleads/client-sdk/engine-workflows";
import {
  countBackgroundHttpInFlight,
  hasBackgroundHttpInFlight,
} from "../engine/sync/engineSyncWork";

const LANE_ACTION_BY_STATUS: Record<SyncLaneStatus, SyncLaneLastAction> = {
  complete: "completed",
  error: "failed",
  idle: "registered",
  queued: "requested",
  running: "started",
};

function resolveStructuralLaneStatus(input: {
  readonly complete: boolean;
  readonly lastError: string | null;
  readonly requested: boolean;
  readonly running: boolean;
}): SyncLaneStatus {
  if (input.running) return "running";
  if (input.requested) return "queued";
  if (input.lastError !== null) return "error";
  return input.complete ? "complete" : "idle";
}

function resolveLastFailedAt(
  lastError: string | null,
  previous: SyncLaneSnapshot | undefined,
  now: string,
): string | null {
  if (lastError === null) return previous?.lastFailedAt ?? null;
  if (previous?.lastError === lastError) return previous.lastFailedAt ?? now;
  return now;
}

function latestIsoTimestamp(
  ...candidates: ReadonlyArray<string | null | undefined>
): string | null {
  let best: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const ms = Date.parse(candidate);
    if (best === null) {
      best = candidate;
      bestMs = ms;
      continue;
    }
    if (!Number.isNaN(ms) && (Number.isNaN(bestMs) || ms > bestMs)) {
      best = candidate;
      bestMs = ms;
    } else if (Number.isNaN(ms) && Number.isNaN(bestMs) && candidate > best) {
      best = candidate;
    }
  }
  return best;
}

function resolveLastCompletedAt(
  rootListingConfirmedAt: string | null,
  newCompletion: boolean,
  complete: boolean,
  previousCompletedAt: string | null | undefined,
  now: string,
): string | null {
  if (!complete && rootListingConfirmedAt === null) return null;
  return (
    latestIsoTimestamp(
      rootListingConfirmedAt,
      previousCompletedAt,
      newCompletion ? now : null,
    ) ?? now
  );
}

function resolveTransitionTimestamp(
  entering: boolean,
  active: boolean,
  previousValue: string | null | undefined,
  fallback: string | null,
  now: string,
): string | null {
  if (entering) return now;
  if (active) return previousValue ?? now;
  return previousValue ?? fallback;
}

interface StructuralLaneTransitions {
  readonly newCompletion: boolean;
  readonly newRequest: boolean;
  readonly newStart: boolean;
  readonly observedCompletion: boolean;
}

function resolveStructuralLaneTimestamps(input: {
  readonly complete: boolean;
  readonly lastError: string | null;
  readonly now: string;
  readonly previous: SyncLaneSnapshot | undefined;
  readonly requested: boolean;
  readonly rootListingConfirmedAt: string | null;
  readonly running: boolean;
  readonly status: SyncLaneStatus;
  readonly transitions: StructuralLaneTransitions;
}) {
  const { now, previous, transitions } = input;
  const lastCompletedAt = resolveLastCompletedAt(
    input.rootListingConfirmedAt,
    transitions.observedCompletion,
    input.complete,
    previous?.lastCompletedAt,
    now,
  );
  const lastStartedAt = resolveTransitionTimestamp(
    transitions.newStart,
    input.running,
    previous?.lastStartedAt,
    lastCompletedAt,
    now,
  );
  const lastRequestedAt = resolveTransitionTimestamp(
    transitions.newRequest,
    input.requested || input.running,
    previous?.lastRequestedAt,
    lastStartedAt,
    now,
  );
  const lastFailedAt = resolveLastFailedAt(input.lastError, previous, now);
  const lastActionAt =
    previous?.status === input.status &&
    previous.lastCompletedAt === lastCompletedAt
      ? previous.lastActionAt
      : now;
  return {
    lastActionAt,
    lastCompletedAt,
    lastFailedAt,
    lastRequestedAt,
    lastStartedAt,
  };
}

function resolveStructuralLaneCounts(input: {
  readonly complete: boolean;
  readonly lastError: string | null;
  readonly previous: SyncLaneSnapshot | undefined;
  readonly transitions: StructuralLaneTransitions;
}) {
  const { previous, transitions } = input;
  const newError =
    input.lastError !== null && previous?.lastError !== input.lastError;
  return {
    errorCount: (previous?.errorCount ?? 0) + (newError ? 1 : 0),
    requestCount:
      (previous?.requestCount ?? (input.complete ? 1 : 0)) +
      (transitions.newRequest ? 1 : 0),
    runCount: (previous?.runCount ?? 0) + (transitions.newCompletion ? 1 : 0),
  };
}

function resolveStructuralLaneTransitions(
  laneStatus: SyncLaneStatus,
  requested: boolean,
  running: boolean,
  previous: SyncLaneSnapshot | undefined,
): StructuralLaneTransitions {
  const newCompletion =
    laneStatus === "complete" && previous?.status !== "complete";
  const wasActive = Boolean(previous?.running || previous?.requested);
  return {
    newCompletion,
    newRequest: (requested || running) && !wasActive,
    newStart: running && !previous?.running,
    observedCompletion: newCompletion && wasActive,
  };
}

function buildEngineStructuralLane(
  status: EngineWasmSyncStatus | null,
  previous: SyncLaneSnapshot | undefined,
  now: string,
  structuralHttpInFlight: boolean,
): SyncLaneSnapshot {
  const active = status?.lifecycle === "active";
  const signInRequired =
    active &&
    status.authenticated &&
    status.sessionStanding === "sign_in_required";
  const running =
    active &&
    !signInRequired &&
    (status.rootRefreshInProgress === true ||
      structuralHttpInFlight ||
      (status.authenticated && !status.treeReady) ||
      isEngineSyncRetrying(status));
  const requested =
    active &&
    !signInRequired &&
    status.authenticated &&
    !status.credentialsInstalled;
  const lastError =
    status?.primaryAttention ??
    (signInRequired ? "Sign-in required to resume syncing" : null);
  const complete = Boolean(status?.treeReady || status?.rootListingConfirmed);
  const laneStatus = resolveStructuralLaneStatus({
    complete,
    lastError,
    requested,
    running,
  });
  const transitions = resolveStructuralLaneTransitions(
    laneStatus,
    requested,
    running,
    previous,
  );
  const timestamps = resolveStructuralLaneTimestamps({
    complete,
    lastError,
    now,
    previous,
    requested,
    rootListingConfirmedAt: status?.rootListingConfirmedAt ?? null,
    running,
    status: laneStatus,
    transitions,
  });
  const counts = resolveStructuralLaneCounts({
    complete,
    lastError,
    previous,
    transitions,
  });
  return {
    blobStorageKey: null,
    ...counts,
    key: "engine:containers",
    label: "Containers",
    lastAction: LANE_ACTION_BY_STATUS[laneStatus],
    ...timestamps,
    lastError,
    phase: "structural",
    progress: null,
    registrationIndex: 0,
    requested,
    runAbandoned: false,
    runDurations: previous?.runDurations ?? null,
    running,
    status: laneStatus,
  };
}

function buildPendingEngineLane(input: {
  readonly key: string;
  readonly label: string;
  readonly now: string;
  readonly phase: "blob" | "document";
  readonly previous: SyncLaneSnapshot | undefined;
  readonly registrationIndex: number;
  readonly running: boolean;
}): SyncLaneSnapshot {
  const { key, label, now, phase, previous, registrationIndex, running } =
    input;
  const status: SyncLaneStatus = running ? "running" : "queued";
  const lastStartedAt = running
    ? previous?.running
      ? (previous.lastStartedAt ?? now)
      : now
    : (previous?.lastStartedAt ?? null);
  return {
    blobStorageKey: null,
    errorCount: previous?.errorCount ?? 0,
    key,
    label,
    lastAction: LANE_ACTION_BY_STATUS[status],
    lastActionAt: previous?.status === status ? previous.lastActionAt : now,
    lastCompletedAt: previous?.lastCompletedAt ?? null,
    lastError: null,
    lastFailedAt: previous?.lastFailedAt ?? null,
    lastRequestedAt: previous?.lastRequestedAt ?? now,
    lastStartedAt,
    phase,
    progress: null,
    registrationIndex,
    requestCount: previous?.requestCount ?? 1,
    requested: !running,
    runAbandoned: false,
    runCount: previous?.runCount ?? 0,
    runDurations: previous?.runDurations ?? null,
    running,
    status,
  };
}

function mapPendingEngineLanes(input: {
  readonly entries: ReadonlyArray<{ readonly localId: string }>;
  readonly keyPrefix: string;
  readonly now: string;
  readonly offset: number;
  readonly phase: "blob" | "document";
  readonly prevByKey: ReadonlyMap<string, SyncLaneSnapshot>;
  readonly runningTail: boolean;
}): SyncLaneSnapshot[] {
  const { entries, keyPrefix, now, offset, phase, prevByKey, runningTail } =
    input;
  return entries.map((item, index) => {
    const key = `${keyPrefix}${item.localId}`;
    return buildPendingEngineLane({
      key,
      label: item.localId,
      now,
      phase,
      previous: prevByKey.get(key),
      registrationIndex: offset + index,
      running: runningTail && index === entries.length - 1,
    });
  });
}

/** Projects Rust engine sync status into domain sync lanes for UI and reports. */
export function projectEngineSyncSnapshot(
  status: EngineWasmSyncStatus | null,
  previous: DomainSyncSnapshot | null,
  now = new Date().toISOString(),
): DomainSyncSnapshot {
  const prevByKey = new Map(
    (previous?.lanes ?? []).map((lane) => [lane.key, lane]),
  );
  const active = status?.lifecycle === "active";
  const signInRequired =
    active &&
    status.authenticated &&
    status.sessionStanding === "sign_in_required";
  const backgroundHttpCount =
    status === null ? 0 : countBackgroundHttpInFlight(status);
  const docEntries = status?.pendingDocumentSyncs ?? [];
  const blobEntries = status?.pendingAttachmentSyncs ?? [];
  const nonDiscoveryBackgroundHttp = Math.max(
    0,
    backgroundHttpCount - (status?.discoveryHttpInFlight === true ? 1 : 0),
  );
  const canRunPendingLane =
    active &&
    status.authenticated &&
    !signInRequired &&
    status.credentialsInstalled &&
    nonDiscoveryBackgroundHttp > 0;
  const docLaneRunning = canRunPendingLane && docEntries.length > 0;
  const blobLaneRunning =
    canRunPendingLane && !docLaneRunning && blobEntries.length > 0;
  const inFlightDocOrBlobCount =
    (docLaneRunning ? 1 : 0) + (blobLaneRunning ? 1 : 0);
  const structuralHttpInFlight = Boolean(
    status &&
      (status.discoveryHttpInFlight === true ||
        backgroundHttpCount > inFlightDocOrBlobCount),
  );
  const structural = buildEngineStructuralLane(
    status,
    prevByKey.get("engine:containers"),
    now,
    structuralHttpInFlight,
  );
  const docLanes = mapPendingEngineLanes({
    entries: docEntries,
    keyPrefix: "documents:",
    now,
    offset: 1,
    phase: "document",
    prevByKey,
    runningTail: docLaneRunning,
  });
  const blobLanes = mapPendingEngineLanes({
    entries: blobEntries,
    keyPrefix: "engine:attachment:",
    now,
    offset: docLanes.length + 1,
    phase: "blob",
    prevByKey,
    runningTail: blobLaneRunning,
  });
  const lanes = [structural, ...docLanes, ...blobLanes];
  const hasPendingWork = lanes.some((lane) => lane.running || lane.requested);
  return {
    hasPendingWork,
    lanes,
    pumpActive: lanes.some((lane) => lane.running),
    updatedAt: now,
  };
}

/** Whether structural background sync is actively working without failing. */
export function isEngineStructuralSyncActive(
  status: EngineWasmSyncStatus | null,
): boolean {
  if (status === null) return true;
  const hasLaneErrors = Object.keys(status.lastLaneErrors ?? {}).length > 0;
  if (
    status.lifecycle !== "active" ||
    !status.authenticated ||
    status.primaryAttention !== null ||
    status.sessionStanding === "sign_in_required" ||
    hasLaneErrors
  ) {
    return false;
  }
  return (
    !status.credentialsInstalled ||
    !status.treeReady ||
    status.rootRefreshInProgress ||
    status.discoveryHttpInFlight === true ||
    hasBackgroundHttpInFlight(status) ||
    status.pendingDocumentSyncs.length > 0
  );
}
