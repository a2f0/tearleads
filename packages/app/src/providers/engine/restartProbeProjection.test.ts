import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createEngineWasmHost,
  type EngineWasmHostEffect,
  type EngineWasmSqliteDatabase,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createRestartProbeTraceRecorder,
  persistRestartProbeTrace,
} from "@tearleads/test-utils";
import { serializeWsServerMessage } from "@tearleads/validators/realtime";

/**
 * Projects a fault-injected run of the Rust engine's real interest-barrier
 * (`tearleads-engine`'s `RealtimeController` inside `tearleads-engine-wasm`)
 * onto the RestartProbeConvergence model's action vocabulary. The recorded
 * trace is replayed through TLC by
 * `scripts/protocol/checkRestartProbeProjection.ts`, so an ordering the model
 * rejects — a declaration before the socket opens, or an acknowledgement
 * without a matching declaration — fails `check:fast`.
 */

const CONTAINER_ID = "55555555-5555-4555-8555-555555555555";
const DOCUMENT_ID = "66666666-6666-4666-8666-666666666666";
const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  let lastChanges = 0;
  let totalChanges = 0;
  return {
    exec(sql, options) {
      const stmt = db.query(sql);
      const rawBindings = (options?.bind ?? []) as ReadonlyArray<
        string | number | bigint | Uint8Array | null
      >;
      if (stmt.columnNames.length > 0) {
        if (options?.columnNames) {
          options.columnNames.push(...stmt.columnNames);
        }
        const rows = stmt.values(...rawBindings);
        if (options?.resultRows) {
          for (const row of rows) {
            options.resultRows.push(row as unknown[]);
          }
        }
        lastChanges = 0;
      } else {
        const res = stmt.run(...rawBindings);
        lastChanges = Number(res.changes);
        totalChanges += lastChanges;
      }
    },
    changes(total) {
      return total ? totalChanges : lastChanges;
    },
  };
}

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
  const wasmBytes = readFileSync(ENGINE_WASM_PATH);
  const db = new Database(":memory:");
  let nowMs = 1_700_000_000_000;
  const host = createEngineWasmHost({
    blobs: {
      deleteBlob: () => undefined,
      readBlob: () => null,
      writeBlob: () => undefined,
    },
    database: createBunSqliteAdapter(db),
    nowMs: () => nowMs,
    wasmModule: new Uint8Array(wasmBytes),
  });

  try {
    host.migrateSchema();
    host.upsertContainer({
      displayName: "Root",
      effectiveAccessLevel: "admin",
      id: CONTAINER_ID,
      organizationId: "org-1",
    });

    host.syncInit({
      apiOrigin: "https://api.example.test",
      deviceId: "dev-1",
      userId: "user-1",
    });
    const signing = generateSigningSeedAndKeyPair();
    const credsStatus = host.syncInstallCredentials({
      author: {
        organizationId: "org-1",
        signerDeviceId: "dev-1",
        signerPublicKeyBase64: bytesToBase64(signing.signingPublicKey),
        signerSecretKeyBase64: bytesToBase64(signing.signingPrivateKey),
        signerUserId: "user-1",
      },
    });
    expect(credsStatus.treeReady).toBe(true);
    host.syncSetSession({
      issuedAtMs: nowMs,
      loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-ticket-initial" },
      token: "tok-1",
      userId: "user-1",
    });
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
    // invalidates the documents slice.
    const hintStatus = host.syncOnWsFrame(
      serializeWsServerMessage({
        containerIds: [CONTAINER_ID],
        documentId: DOCUMENT_ID,
        type: "document_update_created",
        updateIds: ["update-1"],
      }),
    );
    const invalidatedDocs = hintStatus.effects.some(
      (e) => e.type === "invalidateSlices" && e.sliceKeys.includes("documents"),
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
