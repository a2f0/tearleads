import {
  readUserTimingClock,
  recordUserTimingEntry,
} from "../shared/userTiming";
import { classifyDatabaseFailure } from "../sqlite/availability/databaseBusyRetry";
import type {
  DomainSyncCoordinatorState,
  SyncLaneState,
} from "./coordinatorState";
import {
  describeSyncLaneError,
  publishSyncCoordinatorSnapshot,
} from "./coordinatorState";
import type { SyncLaneConfig, SyncPass } from "./syncLaneConfig";
import {
  hasPendingRequest,
  transitionSyncLaneRequest,
  transitionSyncLaneRun,
} from "./syncLaneMachine";
import { addSyncLaneRunDuration, createSyncTimestamp } from "./syncTelemetry";

const SYNC_LANE_WATCHDOG_MS = 120_000;
const FAILED_LANE_REARM_BACKOFF_MS = 1000;

type SyncLaneRunResult =
  | { status: "completed" }
  | { status: "busy"; error: unknown }
  | { status: "failed"; error: unknown };

// Keyed on the registered config so a discarded lane is collectable.
const lastReportedFailureByConfig = new WeakMap<SyncLaneConfig, string>();

// Local-only dedup key. describeSyncLaneError joins messages without their
// types, so the name keeps a swallowed DatabaseUnavailableError distinct from
// a plain Error carrying the same text; the cause chain keeps a re-wrapped
// failure distinct from its origin.
function describeSyncLaneFailureSignature(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  return JSON.stringify([name, describeSyncLaneError(error)]);
}

// Observability only: a failing lane re-arms every FAILED_LANE_REARM_BACKOFF_MS
// for the rest of the session, and mobile WebViews are never reloaded, so an
// unrecoverable lane would report once a second. The signature is deliberately
// never cleared on a completed run: alternating success and failure would
// re-admit the same report every pass and evict the surrounding diagnostic
// trail from the host's bounded log.
function reportUnexpectedSyncLaneFailure(
  state: SyncLaneState,
  error: unknown,
): void {
  const report = state.config.reportUnexpectedError;
  if (!report) return;
  const signature = describeSyncLaneFailureSignature(error);
  if (lastReportedFailureByConfig.get(state.config) === signature) return;
  lastReportedFailureByConfig.set(state.config, signature);
  try {
    void Promise.resolve(report(error)).catch(() => undefined);
  } catch {
    // Hosts may throw synchronously or return a rejected promise.
  }
}

async function runSyncLane(
  state: SyncLaneState,
  pass: SyncPass,
): Promise<SyncLaneRunResult> {
  try {
    await state.config.run(pass);
    return { status: "completed" };
  } catch (error: unknown) {
    if (state.config.shouldIgnoreError?.(error)) {
      return { status: "completed" };
    }
    if (classifyDatabaseFailure(error) === "busy") {
      return { status: "busy", error };
    }
    reportUnexpectedSyncLaneFailure(state, error);

    if (state.config.onUnexpectedError) {
      state.config.onUnexpectedError(error);
      return { status: "failed", error };
    }

    throw error;
  }
}

// Console-only on purpose. This runs only when the lane's OWN error handler
// already threw, so it must never route through reportUnexpectedSyncLaneFailure
// as well: re-entering a handler that just threw would reject runResultPromise
// from inside its own onRejected callback, leaving the run live forever,
// which wedges the lane for the rest of the session.
function reportUnexpectedSyncLaneError(state: SyncLaneState, error: unknown) {
  console.error(`Failed to run sync lane ${state.key}:`, error);
}

function recordSyncLaneRunResult(
  lane: SyncLaneState,
  runResult: SyncLaneRunResult,
): void {
  lane.lastActionAt = createSyncTimestamp();
  if (runResult.status === "failed") {
    lane.errorCount += 1;
    lane.lastAction = "failed";
    lane.lastError = describeSyncLaneError(runResult.error);
    lane.lastFailedAt = lane.lastActionAt;
  } else if (runResult.status === "busy") {
    // Transient cross-tab lock contention is re-queued automatically and must
    // neither increment errorCount nor leave the lane in an error state.
    lane.lastAction = "requested";
    lane.lastError = null;
  } else {
    lane.lastAction = "completed";
    lane.lastCompletedAt = lane.lastActionAt;
    lane.lastError = null;
  }
}

// Times a settled run and draws it on the DevTools "Sync lanes" track. A
// watchdog verdict is not a settlement and records nothing: the abandoned run
// is timed when its late result arrives.
function recordSyncLaneRunTiming(
  lane: SyncLaneState,
  startedAtMs: number,
  runResult: SyncLaneRunResult,
  abandoned: boolean,
): void {
  const endedAtMs = readUserTimingClock();
  lane.runDurations = addSyncLaneRunDuration(
    lane.runDurations,
    endedAtMs - startedAtMs,
  );
  recordUserTimingEntry({
    endMs: endedAtMs,
    failed: runResult.status === "failed",
    name: `Sync lane: ${lane.config.label ?? lane.key}`,
    properties: [
      ["phase", lane.config.phase ?? "document"],
      ["outcome", runResult.status],
      ["watchdog", abandoned ? "abandoned" : "within limit"],
    ],
    startMs: startedAtMs,
    track: "Sync lanes",
  });
}

// Replace the watchdog failure with the late result, then release queued work.
function settleAbandonedSyncLaneRun(
  coordinatorState: DomainSyncCoordinatorState,
  lane: SyncLaneState,
  run: { readonly startedAtMs: number; readonly token: object },
  runResult: SyncLaneRunResult,
  wake: () => void,
): void {
  if (lane.run.status !== "abandoned" || lane.run.token !== run.token) {
    return;
  }
  lane.run = transitionSyncLaneRun(lane.run, {
    type: "settle",
    token: run.token,
  });
  recordSyncLaneRunTiming(lane, run.startedAtMs, runResult, true);
  if (runResult.status === "busy" && !coordinatorState.disposed) {
    lane.request = transitionSyncLaneRequest(lane.request, { type: "request" });
  }
  recordSyncLaneRunResult(lane, runResult);
  publishSyncCoordinatorSnapshot(coordinatorState);
  if (!coordinatorState.disposed && hasPendingRequest(lane.request)) {
    wake();
  }
}

function startSyncLaneRun(
  coordinatorState: DomainSyncCoordinatorState,
  lane: SyncLaneState,
  pass: SyncPass,
) {
  const runToken = {};
  lane.request = transitionSyncLaneRequest(lane.request, { type: "clear" });
  lane.run = transitionSyncLaneRun(lane.run, {
    type: "start",
    token: runToken,
  });
  // A pump run supersedes an upload session on its key, as runCount does.
  lane.uploadSession = null;
  lane.runCount += 1;
  lane.lastAction = "started";
  lane.lastActionAt = createSyncTimestamp();
  lane.lastStartedAt = lane.lastActionAt;
  publishSyncCoordinatorSnapshot(coordinatorState);
  const startedAtMs = readUserTimingClock();

  // Keep follow-up requests even on failure to preserve phase ordering; see
  // docs/sync/client-sync-ordering.md.
  // The fallback also catches errors thrown by the lane's error handlers.
  const runResultPromise: Promise<SyncLaneRunResult> = runSyncLane(
    lane,
    pass,
  ).then(
    (result) => result,
    (error: unknown) => {
      reportUnexpectedSyncLaneError(lane, error);
      return { status: "failed", error };
    },
  );

  return { runToken, runResultPromise, startedAtMs };
}

export async function runCoordinatorLane(
  coordinatorState: DomainSyncCoordinatorState,
  lane: SyncLaneState,
  pass: SyncPass,
  wake: () => void,
): Promise<void> {
  const { runToken, runResultPromise, startedAtMs } = startSyncLaneRun(
    coordinatorState,
    lane,
    pass,
  );
  // Clamp overrides to at least 1ms so every run has a chance to complete.
  const watchdogMs = Math.max(
    1,
    lane.config.watchdogMs ?? SYNC_LANE_WATCHDOG_MS,
  );
  let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  const raceOutcome = await Promise.race([
    runResultPromise.then((result) => ({
      kind: "settled" as const,
      result,
    })),
    new Promise<{ kind: "timed-out" }>((resolve) => {
      watchdogTimer = setTimeout(
        () => resolve({ kind: "timed-out" }),
        watchdogMs,
      );
    }),
  ]);
  if (watchdogTimer !== null) {
    clearTimeout(watchdogTimer);
  }

  let runResult: SyncLaneRunResult;
  if (raceOutcome.kind === "settled") {
    lane.run = transitionSyncLaneRun(lane.run, {
      type: "settle",
      token: runToken,
    });
    runResult = raceOutcome.result;
    recordSyncLaneRunTiming(lane, startedAtMs, runResult, false);
  } else {
    lane.run = transitionSyncLaneRun(lane.run, {
      type: "time-out",
      token: runToken,
    });
    runResult = {
      status: "failed",
      error: new Error(
        `Sync lane watchdog: run exceeded ${watchdogMs}ms; continuing with other lanes`,
      ),
    };
    void runResultPromise.then((result) =>
      settleAbandonedSyncLaneRun(
        coordinatorState,
        lane,
        { startedAtMs, token: runToken },
        result,
        wake,
      ),
    );
  }
  if (
    runResult.status === "busy" &&
    raceOutcome.kind === "settled" &&
    !coordinatorState.disposed
  ) {
    // A busy refusal is transient: re-request the lane even when no other
    // trigger arrived so it resumes automatically after the cooldown.
    lane.request = transitionSyncLaneRequest(lane.request, { type: "request" });
  }
  recordSyncLaneRunResult(lane, runResult);
  publishSyncCoordinatorSnapshot(coordinatorState);

  if (
    (runResult.status === "failed" || runResult.status === "busy") &&
    hasPendingRequest(lane.request) &&
    raceOutcome.kind === "settled"
  ) {
    // A fresh hint cannot bypass a failed lane's cooldown. Other document
    // lanes remain runnable; structural retries still preserve the barrier.
    const backoffToken = {};
    lane.run = transitionSyncLaneRun(lane.run, {
      type: "back-off",
      token: backoffToken,
    });
    setTimeout(() => {
      lane.run = transitionSyncLaneRun(lane.run, {
        type: "backoff-expire",
        token: backoffToken,
      });
      wake();
    }, FAILED_LANE_REARM_BACKOFF_MS);
  }
}
