import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { realSqliteWasmBackend } from "./coLocatedEngine.testUtils";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineResponse,
} from "./coLocatedRustEngineProtocol";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineWorker";
import type { CoLocatedEngineOpenOptions } from "./protocol";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

const TEST_OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-engine-worker-test",
  key: "a".repeat(64),
  persistence: "memory",
  scopeKey: "scope-rust-1",
};

function sha256Hex(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function createWorkerBridge(
  host: ReturnType<typeof createCoLocatedRustEngineWorkerHost>,
) {
  const workerSide = new EventTarget();
  let nextId = 1;
  let inboundMessages = 0;
  let outboundPostMessages = 0;
  const pending = new Map<
    number,
    (response: CoLocatedRustEngineResponse) => void
  >();

  const detach = host.attach({
    addEventListener(type, listener) {
      workerSide.addEventListener(type, (event) => {
        if (event instanceof MessageEvent) {
          inboundMessages += 1;
          listener(event);
        }
      });
    },
    postMessage(response) {
      outboundPostMessages += 1;
      const resolvePending = pending.get(response.id);
      if (resolvePending) {
        pending.delete(response.id);
        resolvePending(response);
      }
    },
  });

  function send<
    TReq extends CoLocatedRustEngineRequest extends infer R
      ? R extends { readonly id: number }
        ? Omit<R, "id">
        : never
      : never,
  >(request: TReq): Promise<CoLocatedRustEngineResponse> {
    const id = nextId++;
    const envelope = { ...request, id } as CoLocatedRustEngineRequest;
    return new Promise<CoLocatedRustEngineResponse>((resolve) => {
      pending.set(id, resolve);
      queueMicrotask(() => {
        workerSide.dispatchEvent(
          new MessageEvent("message", { data: envelope }),
        );
      });
    });
  }

  return {
    detach,
    getInboundMessages: () => inboundMessages,
    getOutboundPostMessages: () => outboundPostMessages,
    send,
  };
}

describe("coLocatedRustEngineWorker (real tearleads_engine_wasm.wasm + real ChaCha20 sqlite3.wasm)", () => {
  test("executes 74-table migration, Loro docs, FTS5 secret filtering, and encrypted backup restore with one message per command", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const blobs = createInMemoryEngineBlobStore();
    let clockMs = 1_775_044_800_000;

    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      blobs,
      nowMs: () => clockMs,
      wasmModule: wasmBytes,
    });
    const worker = createWorkerBridge(host);

    try {
      const openResp = await worker.send({
        method: "open",
        options: { ...TEST_OPEN_OPTIONS, dbName: "rust-engine-worker-test-1" },
      });
      expect(openResp.ok).toBe(true);
      if (!openResp.ok || openResp.payload.kind !== "opened") {
        throw new Error("expected opened payload");
      }
      expect(openResp.payload.version.schemaVersion).toBe(25);
      expect(openResp.payload.version.tableCount).toBe(74);

      const migResp = await worker.send({ method: "migrateSchema" });
      expect(migResp.ok).toBe(true);
      if (!migResp.ok || migResp.payload.kind !== "migrated") {
        throw new Error("expected migrated payload");
      }
      expect(migResp.payload.result.tableCount).toBe(74);

      const ctrResp = await worker.send({
        method: "upsertContainer",
        params: {
          displayName: "Encrypted Vault",
          id: "ctr-vault",
          organizationId: "org-1",
        },
      });
      expect(ctrResp.ok).toBe(true);

      const blobPayload = new TextEncoder().encode("real-sqlite3-wasm-blob");
      const writeBlobResp = await worker.send({
        bytes: blobPayload,
        method: "writeBlob",
        storageKey: "vault-blob-1",
      });
      expect(writeBlobResp.ok).toBe(true);

      const saveResp = await worker.send({
        method: "saveDocument",
        params: {
          attachments: [
            {
              blobId: "b1",
              byteLength: blobPayload.byteLength,
              contentSha256: sha256Hex(blobPayload),
              mimeType: "text/plain",
              name: "notes.txt",
              slotId: "slot-1",
              storageKey: "vault-blob-1",
            },
          ],
          containerId: "ctr-vault",
          documentKind: "note",
          localId: "doc-1",
          organizationId: "org-1",
          text: "ChaCha20 Worker\n\nRuns inside sqlite3.wasm with zero SQL IPC.",
        },
      });
      expect(saveResp.ok).toBe(true);
      if (!saveResp.ok || saveResp.payload.kind !== "documentSaved") {
        throw new Error("expected documentSaved payload");
      }
      expect(saveResp.payload.result.title).toBe("ChaCha20 Worker");
      expect(saveResp.payload.result.searchIndexed).toBe(true);

      clockMs += 1_500;
      const envResp = await worker.send({
        method: "saveDocument",
        params: {
          containerId: "ctr-vault",
          documentKind: "env_file",
          fields: { fileName: "secrets.env" },
          localId: "doc-env",
          organizationId: "org-1",
          rows: [
            {
              fields: { key: "API_SECRET", value: "never_index_secret_9876" },
              id: "r-1",
            },
          ],
        },
      });
      expect(envResp.ok).toBe(true);

      const searchHit = await worker.send({
        method: "searchDocuments",
        query: "sqlite3",
      });
      expect(searchHit.ok).toBe(true);
      if (!searchHit.ok || searchHit.payload.kind !== "searchResults") {
        throw new Error("expected searchResults payload");
      }
      expect(searchHit.payload.localIds).toEqual(["doc-1"]);

      const secretMiss = await worker.send({
        method: "searchDocuments",
        query: "never_index_secret_9876",
      });
      expect(secretMiss.ok).toBe(true);
      if (!secretMiss.ok || secretMiss.payload.kind !== "searchResults") {
        throw new Error("expected searchResults payload");
      }
      expect(secretMiss.payload.localIds).toEqual([]);

      const exportResp = await worker.send({
        method: "exportBackup",
        options: {
          includeBlobs: true,
          kdfIterations: 1_000,
          password: "chacha20-worker-password",
          signingFingerprint: "b".repeat(64),
        },
      });
      expect(exportResp.ok).toBe(true);
      if (!exportResp.ok || exportResp.payload.kind !== "backupExported") {
        throw new Error("expected backupExported payload");
      }
      const archiveBytes = exportResp.payload.result.bytes;
      expect(exportResp.payload.result.blobCount).toBe(1);

      // Verify exact 1:1 inbound/outbound worker postMessage ratio across all 9 coarse RPCs.
      expect(worker.getInboundMessages()).toBe(9);
      expect(worker.getOutboundPostMessages()).toBe(9);

      // Restore the encrypted backup into a brand-new ChaCha20 sqlite3.wasm DB + blob store.
      const freshBlobs = createInMemoryEngineBlobStore();
      const freshHost = createCoLocatedRustEngineWorkerHost({
        backend: realSqliteWasmBackend,
        blobs: freshBlobs,
        nowMs: () => clockMs,
        wasmModule: wasmBytes,
      });
      try {
        const opened2 = await freshHost.dispatch({
          id: 1,
          method: "open",
          options: {
            ...TEST_OPEN_OPTIONS,
            dbName: "rust-engine-worker-test-2",
            key: "c".repeat(64),
            scopeKey: "scope-rust-2",
          },
        });
        expect(opened2.ok).toBe(true);
        const mig2 = await freshHost.dispatch({
          id: 2,
          method: "migrateSchema",
        });
        expect(mig2.ok).toBe(true);
        const restored = await freshHost.dispatch({
          archiveBytes,
          id: 3,
          method: "restoreBackup",
          options: {
            password: "chacha20-worker-password",
            trustDomain: "https://api.tearleads.com",
          },
        });
        expect(restored.ok).toBe(true);
        if (!restored.ok || restored.payload.kind !== "backupRestored") {
          throw new Error("expected backupRestored payload");
        }
        expect(restored.payload.result.restoredBlobCount).toBe(1);
        expect(freshBlobs.readBlob("vault-blob-1")).toEqual(blobPayload);

        const read2 = await freshHost.dispatch({
          id: 4,
          localId: "doc-1",
          method: "readDocument",
        });
        expect(read2.ok).toBe(true);
        if (!read2.ok || read2.payload.kind !== "documentRead") {
          throw new Error("expected documentRead payload");
        }
        expect(read2.payload.document.text).toContain("zero SQL IPC");

        const close2 = await freshHost.dispatch({ id: 5, method: "close" });
        expect(close2.ok).toBe(true);
      } finally {
        freshHost.dispose();
        freshBlobs.clear();
      }

      const closeResp = await worker.send({ method: "close" });
      expect(closeResp.ok).toBe(true);
      expect(host.state.status).toBe("closed");
    } finally {
      worker.detach();
      host.dispose();
      blobs.clear();
    }

    expect(host.state.status).toBe("disposed");
    const afterDispose = await host.dispatch({ id: 99, method: "version" });
    expect(afterDispose.ok).toBe(false);
  });
});
