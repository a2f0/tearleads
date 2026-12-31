import { expect, test } from "bun:test";
import type {
  createEngineWasmHost,
  EngineWasmHostEffect,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import {
  createRestartProbeTraceRecorder,
  persistRestartProbeTrace,
} from "@tearleads/test-utils";
import { serializeWsServerMessage } from "@tearleads/validators/realtime";
import {
  initRestartProbeSession,
  openRestartProbeEngineHost,
  RESTART_PROBE_CONTAINER_ID,
} from "../../../test/helpers/restartProbeHost";

/**
 * Projects a fault-injected run of the Rust engine's real interest-barrier
 * (`tearleads-engine`'s `RealtimeController` inside `tearleads-engine-wasm`)
 * onto the RestartProbeConvergence model's action vocabulary. The recorded
 * trace is replayed through TLC by
 * `scripts/protocol/checkRestartProbeProjection.ts`, so an ordering the model
 * rejects — a declaration before the socket opens, or an acknowledgement
 * without a matching declaration — fails `check:fast`.
 */

const CONTAINER_ID = RESTART_PROBE_CONTAINER_ID;
const DOCUMENT_ID = "66666666-6666-4666-8666-666666666666";

function findKnownContainersDeclarationId(
  effects: readonly EngineWasmHostEffect[],
): string | null {
  for (const effect of effects) {
    if (effect.type !== "sendWebSocket" || effect.text === null) {
      continue;
    }
    const parsed = JSON.parse(effect.text) as {
      containerIds?: unknown;
      declarationId?: unknown;
      type?: unknown;
    };
    if (parsed.type === "known_containers") {
      expect(parsed.containerIds).toEqual([CONTAINER_ID]);
      expect(typeof parsed.declarationId).toBe("string");
      return String(parsed.declarationId);
    }
  }
  return null;
}

function pumpUntilConnectWebSocket(
  host: ReturnType<typeof createEngineWasmHost>,
  initialStatus: EngineWasmSyncStatus,
  ticket: string,
): EngineWasmSyncStatus {
  let status = initialStatus;
  for (let step = 0; step < 6; step += 1) {
    if (status.effects.some((e) => e.type === "connectWebSocket")) {
      return status;
    }
    const httpReq = status.effects.find((e) => e.type === "sendHttp");
    if (httpReq && httpReq.type === "sendHttp") {
      const payload = httpReq.url.includes("/auth/ws-ticket")
        ? { ticket }
        : httpReq.url.includes("/organization-memberships")
          ? { memberships: [], revision: "rev-0" }
          : { containers: [], nextCursor: null };
      status = host.syncDeliverHttpResponse(httpReq.requestId, {
        body: new TextEncoder().encode(JSON.stringify(payload)),
        headers: [{ name: "content-type", value: "application/json" }],
        status: 200,
      });
      continue;
    }
    status = host.syncStep();
  }
  return status;
}

function acknowledgeFrame(declarationId: string): string {
  return serializeWsServerMessage({
    containerIds: [CONTAINER_ID],
    declarationId,
    type: "known_containers_ack",
  });
}

test("interest barrier seams replay onto the RestartProbeConvergence model", () => {
  const recorder = createRestartProbeTraceRecorder("interest-barrier-seams");
  let nowMs = 1_700_000_000_000;
  const { db, host } = openRestartProbeEngineHost(() => nowMs);

  try {
    const credsStatus = initRestartProbeSession(
      host,
      nowMs,
      "ws-ticket-initial",
    );
    expect(credsStatus.treeReady).toBe(true);
    const connectStatus = pumpUntilConnectWebSocket(
      host,
      host.syncStep(),
      "ws-ticket-initial",
    );
    expect(
      connectStatus.effects.some((e) => e.type === "connectWebSocket"),
    ).toBe(true);

    // Pre-trace settle to the model's Init: connected, declared, acknowledged.
    const initialOpen = host.syncOnWsOpen();
    const initialDeclId = findKnownContainersDeclarationId(initialOpen.effects);
    expect(initialDeclId).not.toBeNull();
    let settled = host.syncOnWsFrame(acknowledgeFrame(initialDeclId ?? ""));
    expect(settled.realtimeState).toBe("acknowledged");
    for (let i = 0; i < 6 && settled.pendingHttpRequestId !== null; i += 1) {
      const httpReq = settled.effects.find((e) => e.type === "sendHttp");
      const url = httpReq && httpReq.type === "sendHttp" ? httpReq.url : "";
      const payload = url.includes("/organization-memberships")
        ? { memberships: [], revision: "rev-0" }
        : { containers: [], nextCursor: null };
      settled = host.syncDeliverHttpResponse(settled.pendingHttpRequestId, {
        body: new TextEncoder().encode(JSON.stringify(payload)),
        headers: [{ name: "content-type", value: "application/json" }],
        status: 200,
      });
    }

    // The events socket drops; accepted work is retained.
    const closed = host.syncOnWsClose(1006);
    expect(closed.realtimeState).not.toBe("acknowledged");
    recorder.record({ action: "DisconnectEvents" });

    // A peer commits while disconnected: no hint can be delivered.
    recorder.record({ action: "RemoteBodyAdvance", delivered: false });

    // Advance past reconnect backoff, mint a fresh ticket, and reopen socket.
    const timerEffect = closed.effects.find((e) => e.type === "scheduleTimer");
    let woken: EngineWasmSyncStatus;
    if (timerEffect?.type === "scheduleTimer") {
      nowMs += timerEffect.delayMs + 10;
      woken = host.syncOnTimer(timerEffect.timerId);
    } else {
      nowMs += 2_000;
      woken = host.syncStep();
    }
    const reconnecting = pumpUntilConnectWebSocket(
      host,
      woken,
      "ws-ticket-reconnect",
    );
    expect(
      reconnecting.effects.some((e) => e.type === "connectWebSocket"),
    ).toBe(true);

    // Reconnect: the socket opens with no server interest, and Rust
    // RealtimeController — seeing a ready container tree — sends the
    // authoritative known_containers declaration immediately.
    recorder.record({ action: "OpenEventsSocket" });
    const reopened = host.syncOnWsOpen();
    const declarationId = findKnownContainersDeclarationId(reopened.effects);
    expect(declarationId).not.toBeNull();
    recorder.record({ action: "DeclareKnownContainers" });

    // An acknowledgement from an older connection must not cross this
    // declaration: RealtimeController refuses it, so realtimeState stays
    // declaring-initial and no model action is recorded.
    const staleAck = host.syncOnWsFrame(
      acknowledgeFrame("stale-declaration-id"),
    );
    expect(staleAck.realtimeState).toBe("declaring_initial");

    // The matching acknowledgement is the ordering barrier.
    const matchedAck = host.syncOnWsFrame(
      acknowledgeFrame(declarationId ?? ""),
    );
    expect(matchedAck.realtimeState).toBe("acknowledged");
    recorder.record({ action: "AcknowledgeKnownContainers" });

    // With interest ready, a delivered hint reaches the sync runtime and
    // invalidates canonical document slices.
    const hintStatus = host.syncOnWsFrame(
      serializeWsServerMessage({
        containerIds: [CONTAINER_ID],
        documentId: DOCUMENT_ID,
        type: "document_update_created",
        updateIds: ["update-1"],
      }),
    );
    const invalidatedDocs = hintStatus.effects.some(
      (e) =>
        e.type === "invalidateSlices" &&
        e.sliceKeys.includes("document-session"),
    );
    expect(invalidatedDocs).toBe(true);
    recorder.record({ action: "RemoteBodyAdvance", delivered: true });

    const trace = recorder.trace();
    expect(trace.steps.map((step) => step.action)).toEqual([
      "DisconnectEvents",
      "RemoteBodyAdvance",
      "OpenEventsSocket",
      "DeclareKnownContainers",
      "AcknowledgeKnownContainers",
      "RemoteBodyAdvance",
    ]);
    persistRestartProbeTrace(trace);
  } finally {
    host.dispose();
    db.close();
  }
});
