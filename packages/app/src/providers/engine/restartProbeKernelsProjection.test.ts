import { expect, test } from "bun:test";
import {
  ConnectAttemptReleaseSource,
  ConnectAttemptWaitEventKind,
  ConnectAttemptWaitStatus,
  createClientSubsystemsServiceClient,
  createClientSyncServiceClient,
  SyncLaneRequestEventKind,
  SyncLaneRequestStatus,
  SyncLaneRunEventKind,
  SyncLaneRunStatus,
} from "@tearleads/core";
import { loadLocalWasmTransport } from "@tearleads/core/bun";
import type { EngineWasmHostEffect } from "@tearleads/core/engine-wasm";
import {
  createRestartProbeTraceRecorder,
  persistRestartProbeTrace,
  type RestartProbeTraceRecorder,
} from "@tearleads/test-utils";
import {
  initRestartProbeSession,
  openRestartProbeEngineHost,
  RESTART_PROBE_CONTAINER_ID,
} from "../../../test/helpers/restartProbeHost";

/**
 * Projects runs of the Rust client sync lane / connect-attempt wait kernels
 * (`tearleads-client` via `@tearleads/core`) and live `WasmSyncRuntime`
 * durable-discovery deferral (`tearleads-engine-wasm`) onto the
 * RestartProbeConvergence model's action vocabulary. Replayed through TLC by
 * `scripts/protocol/checkRestartProbeProjection.ts`.
 */

const CONTAINER_ID = RESTART_PROBE_CONTAINER_ID;
const DOCUMENT_ID = "44444444-4444-4444-8444-444444444444";
const LOCAL_ID = "local-probe-1";

interface LaneKernel {
  readonly beginProbe: (recorder: RestartProbeTraceRecorder) => bigint;
  readonly finishProbe: (
    recorder: RestartProbeTraceRecorder,
    token: bigint,
  ) => void;
  readonly isRequested: () => boolean;
  readonly requestProbe: () => void;
  readonly reset: () => void;
}

async function createLaneKernel(): Promise<LaneKernel> {
  const transport = await loadLocalWasmTransport();
  const syncClient = createClientSyncServiceClient(transport);
  let runStatus = SyncLaneRunStatus.IDLE;
  let runToken = 0n;
  let requestStatus = SyncLaneRequestStatus.NONE;
  let nextToken = 1n;

  const isRequested = () => requestStatus !== SyncLaneRequestStatus.NONE;
  const requestProbe = () => {
    const res = syncClient.transitionSyncLaneRequest({
      eventKind: SyncLaneRequestEventKind.REQUEST,
      notBeforeAtMs: 0,
      state: { notBeforeAtMs: 0, status: requestStatus },
    });
    requestStatus = res.state?.status ?? SyncLaneRequestStatus.NONE;
  };
  const clearRequest = () => {
    const res = syncClient.transitionSyncLaneRequest({
      eventKind: SyncLaneRequestEventKind.CLEAR,
      notBeforeAtMs: 0,
      state: { notBeforeAtMs: 0, status: requestStatus },
    });
    requestStatus = res.state?.status ?? SyncLaneRequestStatus.NONE;
  };

  return {
    beginProbe(recorder) {
      const token = nextToken;
      nextToken += 1n;
      const runRes = syncClient.transitionSyncLaneRun({
        eventKind: SyncLaneRunEventKind.START,
        eventTokenId: token,
        state: { status: runStatus, tokenId: runToken },
      });
      runStatus = runRes.state?.status ?? SyncLaneRunStatus.IDLE;
      runToken = runRes.state?.tokenId ?? 0n;
      expect(runStatus).toBe(SyncLaneRunStatus.RUNNING);
      clearRequest();
      recorder.record({
        action: "BeginProbe",
        observed: { probeRequested: isRequested() },
      });
      return token;
    },
    finishProbe(recorder, token) {
      const runRes = syncClient.transitionSyncLaneRun({
        eventKind: SyncLaneRunEventKind.SETTLE,
        eventTokenId: token,
        state: { status: runStatus, tokenId: runToken },
      });
      runStatus = runRes.state?.status ?? SyncLaneRunStatus.IDLE;
      runToken = runRes.state?.tokenId ?? 0n;
      expect(runStatus).toBe(SyncLaneRunStatus.IDLE);
      recorder.record({
        action: "FinishProbe",
        observed: { probeRequested: isRequested() },
      });
    },
    isRequested,
    requestProbe,
    reset() {
      runStatus = SyncLaneRunStatus.IDLE;
      runToken = 0n;
      requestStatus = SyncLaneRequestStatus.NONE;
    },
  };
}

function hasDocumentProjectionRequest(
  effects: readonly EngineWasmHostEffect[],
): boolean {
  return effects.some(
    (e) =>
      e.type === "sendHttp" &&
      e.url.includes("/documents/writer-projections/query"),
  );
}

function insertPersistedDocument(
  db: ReturnType<typeof openRestartProbeEngineHost>["db"],
  snapshotEndVersion: string,
): void {
  db.query(
    `INSERT INTO "documents" (
      app_kind, local_id, document_id, snapshot_end_version, updated_at
    ) VALUES ('documents', ?1, ?2, ?3, '2026-04-07T00:00:00.000Z')`,
  ).run(LOCAL_ID, DOCUMENT_ID, snapshotEndVersion);
}

type ProbeAction = ReturnType<
  RestartProbeTraceRecorder["trace"]
>["steps"][number]["action"];

function finishProbeAndPersistTrace(
  lane: LaneKernel,
  recorder: RestartProbeTraceRecorder,
  expectedActions: ReadonlyArray<ProbeAction>,
): void {
  const token = lane.beginProbe(recorder);
  lane.finishProbe(recorder, token);
  expect(lane.isRequested()).toBe(false);
  expect(recorder.trace().steps.map((step) => step.action)).toEqual([
    ...expectedActions,
  ]);
  persistRestartProbeTrace(recorder.trace());
}

function recordTriggerAndFinishProbe(
  lane: LaneKernel,
  recorder: RestartProbeTraceRecorder,
  action: ProbeAction,
  expectedActions: ReadonlyArray<ProbeAction>,
): void {
  lane.requestProbe();
  recorder.record({
    action,
    observed: { probeRequested: lane.isRequested() },
  });
  expect(lane.isRequested()).toBe(true);
  finishProbeAndPersistTrace(lane, recorder, expectedActions);
}

async function withRestartProbeHost(
  traceName: string,
  run: (ctx: {
    readonly db: ReturnType<typeof openRestartProbeEngineHost>["db"];
    readonly host: ReturnType<typeof openRestartProbeEngineHost>["host"];
    readonly lane: LaneKernel;
    readonly nowMs: number;
    readonly recorder: RestartProbeTraceRecorder;
  }) => Promise<void> | void,
): Promise<void> {
  const lane = await createLaneKernel();
  const recorder = createRestartProbeTraceRecorder(traceName);
  const nowMs = 1_700_000_000_000;
  const { db, host } = openRestartProbeEngineHost(() => nowMs);
  try {
    await run({ db, host, lane, nowMs, recorder });
  } finally {
    host.dispose();
    db.close();
  }
}

test("probe signal kernels replay onto the RestartProbeConvergence model", async () => {
  const recorder = createRestartProbeTraceRecorder("probe-signal-kernels");
  const lane = await createLaneKernel();

  // Delivered peer hint arms the lane request via transitionSyncLaneRequest.
  lane.requestProbe();
  recorder.record({
    action: "RemoteBodyAdvance",
    delivered: true,
    observed: { probeRequested: lane.isRequested() },
  });
  expect(lane.isRequested()).toBe(true);

  // Starting the probe claims the lane token and clears the queued bit.
  let token = lane.beginProbe(recorder);

  // A second hint lands mid-flight: re-queues while run stays RUNNING.
  lane.requestProbe();
  recorder.record({
    action: "RemoteSlotAdvance",
    delivered: true,
    observed: { probeRequested: lane.isRequested() },
  });

  // Settling the first run preserves the mid-flight trailing request.
  lane.finishProbe(recorder, token);
  expect(lane.isRequested()).toBe(true);

  // The coalesced follow-up run consumes the surviving request and settles.
  token = lane.beginProbe(recorder);
  lane.finishProbe(recorder, token);
  expect(lane.isRequested()).toBe(false);

  // Restart clears process-local run/request state.
  recorder.record({ action: "Restart" });
  lane.reset();

  // Re-opening a persisted document queues the startup probe.
  lane.requestProbe();
  recorder.record({
    action: "InitializeOpenedPersistedDocument",
    observed: { probeRequested: lane.isRequested() },
  });
  token = lane.beginProbe(recorder);
  lane.finishProbe(recorder, token);
  expect(lane.isRequested()).toBe(false);

  // Interest-barrier sequence (exercised end-to-end by interest-barrier-seams).
  recorder.record({ action: "OpenEventsSocket" });
  recorder.record({ action: "MarkContainerTreeReady" });
  recorder.record({ action: "DeclareKnownContainers" });

  // Matching ack arms reconnect revalidation; probe runs and settles.
  lane.requestProbe();
  recorder.record({
    action: "AcknowledgeKnownContainers",
    observed: { probeRequested: lane.isRequested() },
  });
  finishProbeAndPersistTrace(lane, recorder, [
    "RemoteBodyAdvance",
    "BeginProbe",
    "RemoteSlotAdvance",
    "FinishProbe",
    "BeginProbe",
    "FinishProbe",
    "Restart",
    "InitializeOpenedPersistedDocument",
    "BeginProbe",
    "FinishProbe",
    "OpenEventsSocket",
    "MarkContainerTreeReady",
    "DeclareKnownContainers",
    "AcknowledgeKnownContainers",
    "BeginProbe",
    "FinishProbe",
  ]);
});

test("startup probe deferral replays onto the RestartProbeConvergence model", async () => {
  const transport = await loadLocalWasmTransport();
  const subsystems = createClientSubsystemsServiceClient(transport);
  await withRestartProbeHost(
    "startup-probe-deferral",
    ({ db, host, lane, nowMs, recorder }) => {
      // Persist an unhydrated remote document row that needs startup discovery.
      insertPersistedDocument(db, "");

      recorder.record({ action: "Restart" });

      // Credentials installed while online & unacknowledged: WasmSyncRuntime
      // sets pending_ack_discovery_recovery = true and defers the document probe
      // behind the in-flight connect attempt, matching transitionConnectAttemptWait.
      initRestartProbeSession(host, nowMs);
      const stepConnecting = host.syncStep();
      expect(
        stepConnecting.effects.some((e) => e.type === "connectWebSocket"),
      ).toBe(true);
      expect(hasDocumentProjectionRequest(stepConnecting.effects)).toBe(false);

      const held = subsystems.transitionConnectAttemptWait({
        acknowledged: false,
        currentAttempt: 0,
        eventKind: ConnectAttemptWaitEventKind.HOLD,
        pendingConnectAttempt: 3,
        status: ConnectAttemptWaitStatus.NONE,
      });
      expect(held.status).toBe(ConnectAttemptWaitStatus.WAITING);
      expect(held.releaseSource).toBe(ConnectAttemptReleaseSource.NONE);
      recorder.record({
        action: "InitializeOpenedPersistedDocument",
        observed: { probeRequested: lane.isRequested() },
      });
      expect(lane.isRequested()).toBe(false);

      // Socket opens, then closes before known_containers_ack arrives.
      recorder.record({ action: "OpenEventsSocket" });
      host.syncOnWsOpen();
      host.syncOnWsClose(1006);

      // Abandoning the attempt releases WasmSyncRuntime's deferred discovery probe
      // AND releases transitionConnectAttemptWait's held state request.
      const releasedStep = host.syncStep();
      expect(hasDocumentProjectionRequest(releasedStep.effects)).toBe(true);
      const abandoned = subsystems.transitionConnectAttemptWait({
        acknowledged: false,
        currentAttempt: held.attempt,
        eventKind: ConnectAttemptWaitEventKind.OBSERVE,
        status: held.status,
      });
      expect(abandoned.status).toBe(ConnectAttemptWaitStatus.NONE);
      expect(abandoned.releaseSource).toBe(
        ConnectAttemptReleaseSource.STATE_REQUEST,
      );
      recordTriggerAndFinishProbe(lane, recorder, "AbandonEventsConnect", [
        "Restart",
        "InitializeOpenedPersistedDocument",
        "OpenEventsSocket",
        "AbandonEventsConnect",
        "BeginProbe",
        "FinishProbe",
      ]);
    },
  );
});

test("a startup open joining an on-demand store replays onto the RestartProbeConvergence model", async () => {
  await withRestartProbeHost(
    "startup-probe-join",
    ({ db, host, lane, nowMs, recorder }) => {
      // Hydrated persisted document with no acknowledged listing coverage yet.
      insertPersistedDocument(db, "v1");
      db.query(
        `INSERT INTO "document_container_projection" (
          document_id, container_id, updated_at
        ) VALUES (?1, ?2, '2026-04-07T00:00:00.000Z')`,
      ).run(LOCAL_ID, CONTAINER_ID);

      recorder.record({ action: "Restart" });

      // Hydrated document does not auto-enqueue a probe on startup before open.
      initRestartProbeSession(host, nowMs);
      const beforeOpen = host.syncStep();
      expect(hasDocumentProjectionRequest(beforeOpen.effects)).toBe(false);
      expect(lane.isRequested()).toBe(false);

      // Opening the view calls request_document_sync_if_needed (`ifNeeded: true`);
      // because the document is not covered by an acknowledged listing, Rust
      // WasmSyncRuntime arms the probe and syncStep dispatches it.
      host.syncRequestDocumentSync(LOCAL_ID, DOCUMENT_ID, true);
      const afterOpen = host.syncStep();
      expect(hasDocumentProjectionRequest(afterOpen.effects)).toBe(true);
      recordTriggerAndFinishProbe(
        lane,
        recorder,
        "InitializeOpenedPersistedDocument",
        [
          "Restart",
          "InitializeOpenedPersistedDocument",
          "BeginProbe",
          "FinishProbe",
        ],
      );
    },
  );
});
