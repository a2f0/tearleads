import {
  CoreSyncLanePhase,
  SyncLaneRequestStatus,
  SyncLaneRunStatus,
} from "@tearleads/core";
import { getRustSyncClient } from "../shared/rustClient";
import { runCoordinatorLane } from "./coordinatorLaneRun";
import type {
  DomainSyncCoordinatorState,
  SyncLaneState,
} from "./coordinatorState";
import {
  hasPendingLaneWork,
  publishSyncCoordinatorSnapshot,
} from "./coordinatorState";
import type { SyncPass } from "./syncLaneConfig";
import {
  type SyncLaneRequest,
  type SyncLaneRun,
  transitionSyncLaneRequest,
} from "./syncLaneMachine";
import { createSyncTimestamp } from "./syncTelemetry";

export interface SyncIdleOptions {
  intervalMs?: number;
  quietMs?: number;
  timeoutMs?: number;
}

const DEFAULT_SYNC_IDLE_INTERVAL_MS = 10;
const DEFAULT_SYNC_IDLE_QUIET_MS = 0;
const DEFAULT_SYNC_IDLE_TIMEOUT_MS = 500;
const DOCUMENT_LANE_CONCURRENCY = 4;
const SYNC_PUMP_MACROTASK_YIELD_INTERVAL = 16;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Priority is a scheduling hint, never permission to abandon active workers.
function readLanePriority(lane: SyncLaneState): number {
  try {
    const priority = lane.config.priority?.() ?? 0;
    return Number.isFinite(priority) ? Math.trunc(priority) : 0;
  } catch {
    return 0;
  }
}

function toProtoPhase(
  phase: SyncLaneState["config"]["phase"],
): CoreSyncLanePhase {
  if (phase === "structural") return CoreSyncLanePhase.STRUCTURAL;
  if (phase === "blob") return CoreSyncLanePhase.BLOB;
  return CoreSyncLanePhase.DOCUMENT;
}

function toProtoRun(run: SyncLaneRun) {
  switch (run.status) {
    case "idle":
      return { status: SyncLaneRunStatus.IDLE, tokenId: 0n };
    case "running":
      return { status: SyncLaneRunStatus.RUNNING, tokenId: 1n };
    case "abandoned":
      return { status: SyncLaneRunStatus.ABANDONED, tokenId: 1n };
    case "backingOff":
      return { status: SyncLaneRunStatus.BACKING_OFF, tokenId: 1n };
  }
}

function toProtoRequest(request: SyncLaneRequest) {
  switch (request.status) {
    case "none":
      return { notBeforeAtMs: 0n, status: SyncLaneRequestStatus.NONE };
    case "queued":
      return { notBeforeAtMs: 0n, status: SyncLaneRequestStatus.QUEUED };
    case "delayed":
      return {
        notBeforeAtMs: BigInt(Math.max(0, Math.trunc(request.notBeforeAtMs))),
        status: SyncLaneRequestStatus.DELAYED,
      };
  }
}

function queryRustCoordinator(
  lanes: Iterable<SyncLaneState>,
  running: ReadonlyMap<SyncLaneState, unknown>,
  disposed: boolean,
) {
  const laneList = Array.from(lanes);
  const byKey = new Map<string, SyncLaneState>();
  const candidates = laneList.map((lane) => {
    byKey.set(lane.key, lane);
    return {
      isActiveWorker: running.has(lane),
      key: lane.key,
      lastRunOrder: BigInt(Math.max(0, lane.lastRunOrder)),
      phase: toProtoPhase(lane.config.phase),
      priority: readLanePriority(lane),
      pumpDriven: lane.pumpDriven,
      registrationIndex: BigInt(Math.max(0, lane.registrationIndex)),
      request: toProtoRequest(lane.request),
      run: toProtoRun(lane.run),
    };
  });
  const response = getRustSyncClient().selectCoordinatorLane({
    disposed,
    lanes: candidates,
    nowMs: BigInt(Date.now()),
  });
  return { byKey, response };
}

function hasRunnableLaneWork(laneValues: Iterable<SyncLaneState>): boolean {
  const { response } = queryRustCoordinator(laneValues, new Map(), false);
  return response.hasRunnableWork;
}

/**
 * Selects and admits the next lane through `tearleads-client`, enforcing
 * `DOCUMENT_LANE_CONCURRENCY`, the structural phase barrier, and priority /
 * fairness tie-breaking (`SyncLaneConcurrency.tla`).
 */
function selectNextRequestedLane(
  lanes: Iterable<SyncLaneState>,
  running: ReadonlyMap<SyncLaneState, unknown>,
  disposed: boolean,
): SyncLaneState | null {
  if (running.size >= DOCUMENT_LANE_CONCURRENCY) {
    return null;
  }
  const { byKey, response } = queryRustCoordinator(lanes, running, disposed);
  if (!response.hasAdmittedLane) {
    return null;
  }
  return byKey.get(response.admittedLaneKey) ?? null;
}

async function runRequestedSyncLanes(
  state: DomainSyncCoordinatorState,
): Promise<void> {
  const running = new Map<SyncLaneState, Promise<void>>();
  // Every lane this drain starts shares its pass token.
  const pass: SyncPass = {};
  let startsSinceYield = 0;
  while (!state.disposed || running.size > 0) {
    // Install the wake-up before selecting or starting work. New requests can
    // fill unused workers even while another document is waiting on the network.
    const wakeup = new Promise<void>((resolve) => {
      state.wakePump = resolve;
    });
    const lane = selectNextRequestedLane(
      state.lanes.values(),
      running,
      state.disposed,
    );
    if (lane) {
      const startedLane = lane;
      lane.lastRunOrder = ++state.nextRunOrder;
      const run = runCoordinatorLane(state, lane, pass, () =>
        scheduleCoordinatorPump(state),
      ).finally(() => {
        running.delete(startedLane);
        state.wakePump?.();
      });
      running.set(lane, run);
      if (++startsSinceYield >= SYNC_PUMP_MACROTASK_YIELD_INTERVAL) {
        await delay(0);
        startsSinceYield = 0;
      }
      continue;
    }
    if (running.size === 0) break;
    await wakeup;
  }
  state.wakePump = null;
}

function scheduleCoordinatorPump(coordinatorState: DomainSyncCoordinatorState) {
  if (coordinatorState.disposed) return;
  if (coordinatorState.pump) {
    coordinatorState.wakePump?.();
    return;
  }

  coordinatorState.pump = Promise.resolve()
    .then(() => runRequestedSyncLanes(coordinatorState))
    .finally(() => {
      coordinatorState.pump = null;
      publishSyncCoordinatorSnapshot(coordinatorState);

      if (
        !coordinatorState.disposed &&
        hasRunnableLaneWork(coordinatorState.lanes.values())
      ) {
        scheduleCoordinatorPump(coordinatorState);
      }
    });
}

function markLaneRequested(lane: SyncLaneState, requestedAt: string): void {
  lane.requestCount += 1;
  lane.lastAction = "requested";
  lane.lastActionAt = requestedAt;
  lane.lastRequestedAt = requestedAt;
}

export function requestLaneSync(
  coordinatorState: DomainSyncCoordinatorState,
  lane: SyncLaneState,
) {
  if (coordinatorState.disposed || !lane.pumpDriven) {
    return;
  }
  lane.request = transitionSyncLaneRequest(lane.request, { type: "request" });
  markLaneRequested(lane, createSyncTimestamp());
  publishSyncCoordinatorSnapshot(coordinatorState);
  scheduleCoordinatorPump(coordinatorState);
}

export function requestLaneSyncAfter(
  coordinatorState: DomainSyncCoordinatorState,
  lane: SyncLaneState,
  delayMs: number,
): void {
  if (coordinatorState.disposed || !lane.pumpDriven) {
    return;
  }
  // An immediate request already owes a pass; a delay never postpones it.
  if (lane.request.status === "queued") {
    return;
  }
  const request = transitionSyncLaneRequest(lane.request, {
    notBeforeAtMs: Date.now() + Math.max(0, delayMs),
    type: "request-after",
  });
  lane.request = request;
  markLaneRequested(lane, createSyncTimestamp());
  publishSyncCoordinatorSnapshot(coordinatorState);
  // Narrowing only: a request-after leaves no other request pending.
  if (request.status !== "delayed") {
    return;
  }
  const scheduledAtMs = request.notBeforeAtMs;
  setTimeout(
    () => {
      const next = transitionSyncLaneRequest(lane.request, {
        notBeforeAtMs: scheduledAtMs,
        type: "delay-elapse",
      });
      if (coordinatorState.disposed || next === lane.request) {
        return;
      }
      lane.request = next;
      publishSyncCoordinatorSnapshot(coordinatorState);
      scheduleCoordinatorPump(coordinatorState);
    },
    Math.max(0, scheduledAtMs - Date.now()),
  );
}

export function requestAllPumpDrivenLanes(
  coordinatorState: DomainSyncCoordinatorState,
): void {
  if (coordinatorState.disposed || coordinatorState.lanes.size === 0) {
    return;
  }

  // Publish all requests together. Observational upload lanes report actual
  // uploads and must never be driven through their no-op runner.
  const requestedAt = createSyncTimestamp();
  let didRequestLane = false;
  for (const lane of coordinatorState.lanes.values()) {
    if (!lane.pumpDriven) {
      continue;
    }
    lane.request = transitionSyncLaneRequest(lane.request, { type: "request" });
    markLaneRequested(lane, requestedAt);
    didRequestLane = true;
  }
  if (!didRequestLane) {
    return;
  }

  publishSyncCoordinatorSnapshot(coordinatorState);
  scheduleCoordinatorPump(coordinatorState);
}

export async function waitForIdleLanes(
  coordinatorState: DomainSyncCoordinatorState,
  options: SyncIdleOptions = {},
): Promise<boolean> {
  const intervalMs = options.intervalMs ?? DEFAULT_SYNC_IDLE_INTERVAL_MS;
  const quietMs = options.quietMs ?? DEFAULT_SYNC_IDLE_QUIET_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_IDLE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let quietStartedAt = Date.now();

  while (Date.now() <= deadline) {
    if (
      !coordinatorState.pump &&
      !hasPendingLaneWork(coordinatorState.lanes.values())
    ) {
      if (Date.now() - quietStartedAt >= quietMs) {
        return true;
      }
    } else {
      quietStartedAt = Date.now();
    }

    await delay(intervalMs);
  }

  return false;
}
