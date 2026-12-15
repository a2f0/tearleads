import type {
  DomainScope,
  DomainSyncSnapshot,
  EngineClient,
  EngineWasmSyncStatus,
  SyncLaneLastAction,
  SyncLaneSnapshot,
  SyncLaneStatus,
} from "@tearleads/client-sdk";
import {
  getDomainSyncCoordinatorSnapshot,
  subscribeToDomainSyncCoordinator,
} from "@tearleads/client-sdk";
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
    previous?.status === input.status ? previous.lastActionAt : now;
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
  const running =
    active &&
    (status.rootRefreshInProgress === true ||
      status.pendingHttpRequestId !== null ||
      (status.authenticated && !status.treeReady));
  const requested =
    active && status.authenticated && !status.credentialsInstalled;
  const lastError = status?.primaryAttention ?? null;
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
      key: `engine:document:${item.localId}`,
      label: item.localId,
      now,
      phase: "document",
      previous: prevByKey.get(`engine:document:${item.localId}`),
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

/**
 * Subscribes to the scope's sync coordinator. Lanes can register while a
 * provider renders (the SDK builds its runtimes in render-time memos), so a
 * snapshot can publish in the middle of another component's render. Telling
 * React then would update that view during the render, so the change is
 * handed over in a microtask, once per burst, and React reads the latest
 * snapshot.
 */
function useDomainSyncSubscription(
  domainScope: DomainScope,
): (listener: () => void) => () => void {
  return useCallback(
    (listener: () => void) => {
      let subscribed = true;
      let scheduled = false;
      const unsubscribe = subscribeToDomainSyncCoordinator(domainScope, () => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (subscribed) listener();
        });
      });
      return () => {
        subscribed = false;
        unsubscribe();
      };
    },
    [domainScope],
  );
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

/** The scope's sync coordinator snapshot, on every lane change. */
export function useDomainSyncSnapshot(
  domainScope: DomainScope,
): DomainSyncSnapshot {
  const engineClient = useIdentityEngineClient();
  const subscribe = useDomainSyncSubscription(domainScope);
  const getSnapshot = useCallback(
    () => getDomainSyncCoordinatorSnapshot(domainScope),
    [domainScope],
  );
  const legacySnapshot = useTearleadsExternalValue(subscribe, getSnapshot);
  const [engineSnapshot, setEngineSnapshot] = useState<DomainSyncSnapshot>(() =>
    projectEngineSyncSnapshot(null, null),
  );
  const handleStatus = useCallback((status: EngineWasmSyncStatus | null) => {
    setEngineSnapshot((previous) =>
      projectEngineSyncSnapshot(status, previous),
    );
  }, []);
  useSubscribeEngineSyncStatus(engineClient, handleStatus);

  return engineClient ? engineSnapshot : legacySnapshot;
}

/**
 * Whether the scope's structural sync, which lists the container tree and
 * pulls each container's details, is still working: a structural lane is
 * running or requested and its last run did not fail (a run the watchdog
 * abandons records a failure too). A failing lane re-arms on a timer for the
 * rest of the session, so counting it would keep the tree from ever looking
 * settled; it counts again once a run completes. That includes the retry
 * after a single transient failure, which reads as settled until it
 * succeeds. Document lanes are left out: they bring content, not containers,
 * and they wait behind a structural lane that is backing off.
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
  if (status.lifecycle !== "active" || !status.authenticated) return false;
  return (
    !status.credentialsInstalled ||
    !status.treeReady ||
    status.rootRefreshInProgress ||
    status.pendingHttpRequestId !== null ||
    status.pendingDocumentSyncs.length > 0
  );
}

/**
 * {@link hasActiveStructuralSync} for the scope's coordinator. A view that
 * only needs that re-renders when it flips, not on every lane's progress.
 */
export function useDomainStructuralSyncActive(
  domainScope: DomainScope,
): boolean {
  const engineClient = useIdentityEngineClient();
  const subscribe = useDomainSyncSubscription(domainScope);
  const getActive = useCallback(
    () =>
      hasActiveStructuralSync(getDomainSyncCoordinatorSnapshot(domainScope)),
    [domainScope],
  );
  const legacyActive = useTearleadsExternalValue(subscribe, getActive);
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

  return engineClient ? engineActive : legacyActive;
}
