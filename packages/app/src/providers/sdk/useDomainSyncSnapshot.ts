import type {
  DomainScope,
  DomainSyncSnapshot,
  EngineClient,
  EngineWasmSyncStatus,
  SyncLaneLastAction,
  SyncLaneSnapshot,
  SyncLaneStatus,
} from "@tearleads/client-sdk";
import { isEngineSyncRetrying } from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useState } from "react";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useTearleadsExternalValue } from "./useTearleadsSubscription";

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

function resolveStructuralLaneTimestamps(input: {
  readonly complete: boolean;
  readonly lastError: string | null;
  readonly now: string;
  readonly previous: SyncLaneSnapshot | undefined;
  readonly requested: boolean;
  readonly rootListingConfirmedAt: string | null;
  readonly running: boolean;
  readonly status: SyncLaneStatus;
}) {
  const { now, previous } = input;
  const lastCompletedAt =
    input.rootListingConfirmedAt ??
    (input.complete ? (previous?.lastCompletedAt ?? now) : null);
  const lastStartedAt = input.running
    ? (previous?.lastStartedAt ?? now)
    : (previous?.lastStartedAt ?? lastCompletedAt);
  const lastRequestedAt =
    input.requested || input.running
      ? (previous?.lastRequestedAt ?? now)
      : (previous?.lastRequestedAt ?? lastStartedAt);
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
  readonly requested: boolean;
  readonly running: boolean;
  readonly status: SyncLaneStatus;
}) {
  const { previous } = input;
  const newError =
    input.lastError !== null && previous?.lastError !== input.lastError;
  const newRequest =
    (input.requested || input.running) &&
    !previous?.running &&
    !previous?.requested;
  const newCompletion = input.complete && previous?.status !== "complete";
  return {
    errorCount: (previous?.errorCount ?? 0) + (newError ? 1 : 0),
    requestCount:
      (previous?.requestCount ?? (input.complete ? 1 : 0)) +
      (newRequest ? 1 : 0),
    runCount: (previous?.runCount ?? 0) + (newCompletion ? 1 : 0),
  };
}

function buildEngineStructuralLane(
  status: EngineWasmSyncStatus | null,
  previous: SyncLaneSnapshot | undefined,
  now: string,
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
      status.pendingHttpRequestId !== null ||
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
  const timestamps = resolveStructuralLaneTimestamps({
    complete,
    lastError,
    now,
    previous,
    requested,
    rootListingConfirmedAt: status?.rootListingConfirmedAt ?? null,
    running,
    status: laneStatus,
  });
  const counts = resolveStructuralLaneCounts({
    complete,
    lastError,
    previous,
    requested,
    running,
    status: laneStatus,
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
}): SyncLaneSnapshot {
  const { key, label, now, phase, previous, registrationIndex } = input;
  return {
    blobStorageKey: null,
    errorCount: previous?.errorCount ?? 0,
    key,
    label,
    lastAction: "requested",
    lastActionAt: previous?.lastActionAt ?? now,
    lastCompletedAt: previous?.lastCompletedAt ?? null,
    lastError: null,
    lastFailedAt: previous?.lastFailedAt ?? null,
    lastRequestedAt: previous?.lastRequestedAt ?? now,
    lastStartedAt: previous?.lastStartedAt ?? null,
    phase,
    progress: null,
    registrationIndex,
    requestCount: previous?.requestCount ?? 1,
    requested: true,
    runAbandoned: false,
    runCount: previous?.runCount ?? 0,
    runDurations: previous?.runDurations ?? null,
    running: false,
    status: "queued",
  };
}

function projectEngineSyncSnapshot(
  status: EngineWasmSyncStatus | null,
  previous: DomainSyncSnapshot | null,
): DomainSyncSnapshot {
  const now = new Date().toISOString();
  const prevByKey = new Map(
    (previous?.lanes ?? []).map((lane) => [lane.key, lane]),
  );
  const structural = buildEngineStructuralLane(
    status,
    prevByKey.get("engine:containers"),
    now,
  );
  const docLanes = (status?.pendingDocumentSyncs ?? []).map((item, index) =>
    buildPendingEngineLane({
      key: `documents:${item.localId}`,
      label: item.localId,
      now,
      phase: "document",
      previous: prevByKey.get(`documents:${item.localId}`),
      registrationIndex: index + 1,
    }),
  );
  const blobLanes = (status?.pendingAttachmentSyncs ?? []).map((item, index) =>
    buildPendingEngineLane({
      key: `engine:attachment:${item.localId}`,
      label: item.localId,
      now,
      phase: "blob",
      previous: prevByKey.get(`engine:attachment:${item.localId}`),
      registrationIndex: docLanes.length + index + 1,
    }),
  );
  const lanes = [structural, ...docLanes, ...blobLanes];
  const hasPendingWork = lanes.some((lane) => lane.running || lane.requested);
  return {
    hasPendingWork,
    lanes,
    pumpActive: structural.running,
    updatedAt: now,
  };
}

function useSubscribeEngineSyncStatus(
  engineClient: EngineClient | null,
  onStatus: (status: EngineWasmSyncStatus | null) => void,
): void {
  useEffect(() => {
    if (!engineClient) {
      onStatus(null);
      return undefined;
    }
    let active = true;
    const apply = (status: EngineWasmSyncStatus | null) => {
      if (active) onStatus(status);
    };
    const unsubscribe = engineClient.onSyncStatus(apply);
    void engineClient
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (res.kind === "syncStatus") apply(res.status);
      })
      .catch(() => {
        apply(null);
      });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [engineClient, onStatus]);
}

const EMPTY_ENGINE_SYNC_SNAPSHOT: DomainSyncSnapshot =
  projectEngineSyncSnapshot(null, null);

interface EngineSyncSnapshotStore {
  getRetrying: () => boolean;
  getSnapshot: () => DomainSyncSnapshot;
  subscribe: (listener: () => void) => () => void;
}

const syncSnapshotStoresByClient = new WeakMap<
  EngineClient,
  EngineSyncSnapshotStore
>();

function getOrCreateEngineSyncSnapshotStore(
  engineClient: EngineClient,
): EngineSyncSnapshotStore {
  const existing = syncSnapshotStoresByClient.get(engineClient);
  if (existing) return existing;

  let snapshot = projectEngineSyncSnapshot(null, null);
  let retrying = false;
  let hydrated = false;
  let unsubscribeEngine: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const apply = (status: EngineWasmSyncStatus | null) => {
    hydrated = true;
    retrying = status !== null && isEngineSyncRetrying(status);
    snapshot = projectEngineSyncSnapshot(status, snapshot);
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const ensureSubscribed = () => {
    if (unsubscribeEngine !== null) return;
    let receivedPush = false;
    unsubscribeEngine = engineClient.onSyncStatus((status) => {
      receivedPush = true;
      apply(status);
    });
    void engineClient
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (listeners.size === 0 || receivedPush) return;
        if (res.kind === "syncStatus") apply(res.status);
      })
      .catch(() => {
        if (listeners.size === 0 || receivedPush) return;
        if (!hydrated) apply(null);
      });
  };

  const store: EngineSyncSnapshotStore = {
    getRetrying: () => retrying,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      ensureSubscribed();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          unsubscribeEngine?.();
          unsubscribeEngine = null;
        }
      };
    },
  };
  syncSnapshotStoresByClient.set(engineClient, store);
  return store;
}

const NOOP_SUBSCRIBE = () => () => undefined;

const GET_EMPTY_ENGINE_SYNC_SNAPSHOT = () => EMPTY_ENGINE_SYNC_SNAPSHOT;
const GET_NOT_RETRYING = () => false;

function useEngineSyncStoreValue<T>(
  select: (store: EngineSyncSnapshotStore) => () => T,
  fallback: () => T,
): T {
  const engineClient = useIdentityEngineClient();
  const store = engineClient
    ? getOrCreateEngineSyncSnapshotStore(engineClient)
    : null;
  return useTearleadsExternalValue(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? select(store) : fallback,
  );
}

/** The active engine's sync snapshot, projected into domain sync lanes. */
export function useDomainSyncSnapshot(
  _domainScope: DomainScope,
): DomainSyncSnapshot {
  return useEngineSyncStoreValue(
    (store) => store.getSnapshot,
    GET_EMPTY_ENGINE_SYNC_SNAPSHOT,
  );
}

/**
 * Whether the active engine is quietly retrying transient failures with no
 * user-actionable refusal (`isEngineSyncRetrying`). Shares the snapshot store
 * subscription so callers add no extra RPCs.
 */
export function useEngineSyncRetrying(): boolean {
  return useEngineSyncStoreValue(
    (store) => store.getRetrying,
    GET_NOT_RETRYING,
  );
}

/**
 * Whether the scope's structural sync, which lists the container tree and
 * pulls each container's details, is still working.
 */
export function hasActiveStructuralSync(snapshot: DomainSyncSnapshot): boolean {
  return snapshot.lanes.some(
    (lane) =>
      lane.phase === "structural" &&
      (lane.running || lane.requested) &&
      lane.lastError === null,
  );
}

function isEngineStructuralSyncActive(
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
    status.pendingHttpRequestId !== null ||
    status.pendingDocumentSyncs.length > 0
  );
}

/**
 * {@link hasActiveStructuralSync} for the active engine client. A view that
 * only needs that re-renders when it flips, not on every lane's progress.
 */
export function useDomainStructuralSyncActive(
  _domainScope: DomainScope,
): boolean {
  const engineClient = useIdentityEngineClient();
  const [engineActive, setEngineActive] = useState<boolean>(
    () => engineClient !== null,
  );
  useEffect(() => {
    setEngineActive(engineClient !== null);
  }, [engineClient]);
  const handleStatus = useCallback((status: EngineWasmSyncStatus | null) => {
    setEngineActive(
      status === null ? false : isEngineStructuralSyncActive(status),
    );
  }, []);
  useSubscribeEngineSyncStatus(engineClient, handleStatus);

  return engineActive;
}
