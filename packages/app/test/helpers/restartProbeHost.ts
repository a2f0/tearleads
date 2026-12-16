import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createEngineWasmHost,
  type EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createBunSqliteAdapter,
  createMemoryEngineBlobStore,
} from "./inMemoryEngineClientFactory";

export const RESTART_PROBE_CONTAINER_ID =
  "55555555-5555-4555-8555-555555555555";
const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

export function openRestartProbeEngineHost(nowMs: () => number): {
  readonly db: Database;
  readonly host: ReturnType<typeof createEngineWasmHost>;
} {
  const db = new Database(":memory:");
  const host = createEngineWasmHost({
    blobs: createMemoryEngineBlobStore(),
    database: createBunSqliteAdapter(db),
    nowMs,
    wasmModule: new Uint8Array(readFileSync(ENGINE_WASM_PATH)),
  });
  host.migrateSchema();
  host.upsertContainer({
    displayName: "Root",
    effectiveAccessLevel: "admin",
    id: RESTART_PROBE_CONTAINER_ID,
    organizationId: "org-1",
  });
  return { db, host };
}

export function initRestartProbeSession(
  host: ReturnType<typeof createEngineWasmHost>,
  nowMs: number,
  wsTicket = "ws-ticket-1",
): EngineWasmSyncStatus {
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
  host.syncSetSession({
    issuedAtMs: nowMs,
    loginWsTicket: { issuedAtMs: nowMs, ticket: wsTicket },
    token: "tok-1",
    userId: "user-1",
  });
  return credsStatus;
}
