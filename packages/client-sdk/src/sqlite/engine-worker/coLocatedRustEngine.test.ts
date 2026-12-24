import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { realSqliteWasmBackend } from "./coLocatedEngine.testUtils";
import {
  createScopeBridge,
  dispatchEngineRequest,
} from "./coLocatedRustEngine.testUtils";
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

describe("coLocatedRustEngineWorker (real tearleads_engine_wasm.wasm + real ChaCha20 sqlite3.wasm)", () => {
  test("executes 86-table migration, Loro docs, FTS5 secret filtering, and encrypted backup restore with one answer per message", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const blobs = createInMemoryEngineBlobStore();
    let clockMs = 1_775_044_800_000;

    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      blobs,
      nowMs: () => clockMs,
      wasmModule: wasmBytes,
    });
    const worker = createScopeBridge(host);

    try {
      const openResp = await worker.send({
        method: "open",
        options: { ...TEST_OPEN_OPTIONS, dbName: "rust-engine-worker-test-1" },
      });
      expect(openResp.ok).toBe(true);
      if (!openResp.ok || openResp.payload.kind !== "opened") {
        throw new Error("expected opened payload");
      }
      expect(openResp.payload.version.schemaVersion).toBe(29);
      expect(openResp.payload.version.tableCount).toBe(86);

      const migResp = await worker.send({ method: "migrateSchema" });
      expect(migResp.ok).toBe(true);
      if (!migResp.ok || migResp.payload.kind !== "migrated") {
        throw new Error("expected migrated payload");
      }
      expect(migResp.payload.result.tableCount).toBe(86);

      const ctrResp = await worker.send({
        method: "upsertContainer",
        params: {
          displayName: "Encrypted Vault",
          id: "ctr-vault",
          organizationId: "org-1",
        },
      });
      expect(ctrResp.ok).toBe(true);

      const listCtrResp = await worker.send({
        method: "listContainers",
        organizationId: "org-1",
      });
      expect(listCtrResp.ok).toBe(true);
      if (!listCtrResp.ok || listCtrResp.payload.kind !== "containers") {
        throw new Error("expected containers payload");
      }
      expect(listCtrResp.payload.containers.map((c) => c.id)).toEqual([
        "ctr-vault",
      ]);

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

      const calSaveResp = await worker.send({
        method: "saveDocument",
        params: {
          containerId: "ctr-vault",
          documentKind: "calendar",
          fields: { name: "Launch" },
          localId: "doc-cal",
          organizationId: "org-1",
          rows: [
            {
              fields: {
                allDay: "true",
                endDate: "2026-07-04",
                startDate: "2026-07-04",
                title: "Rust Engine Milestone",
              },
              id: "ev-1",
            },
          ],
        },
      });
      expect(calSaveResp.ok).toBe(true);

      const calQueryResp = await worker.send({
        endDate: "2026-07-31",
        method: "queryCalendar",
        startDate: "2026-07-01",
      });
      expect(calQueryResp.ok).toBe(true);
      if (!calQueryResp.ok || calQueryResp.payload.kind !== "calendarItems") {
        throw new Error("expected calendarItems payload");
      }
      expect(calQueryResp.payload.items.map((item) => item.title)).toEqual([
        "Rust Engine Milestone",
      ]);

      const listDocsResp = await worker.send({
        containerId: "ctr-vault",
        method: "listDocuments",
      });
      expect(listDocsResp.ok).toBe(true);
      if (!listDocsResp.ok || listDocsResp.payload.kind !== "documents") {
        throw new Error("expected documents payload");
      }
      expect(listDocsResp.payload.documents).toHaveLength(3);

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

      const inspectResp = await worker.send({
        archiveBytes,
        method: "inspectBackup",
        password: "chacha20-worker-password",
      });
      expect(inspectResp.ok).toBe(true);
      if (!inspectResp.ok || inspectResp.payload.kind !== "backupInspected") {
        throw new Error("expected backupInspected payload");
      }
      expect(inspectResp.payload.result.encrypted).toBe(true);
      expect(inspectResp.payload.result.blobCount).toBe(1);

      // Every message gets one answer, and the worker moves every encoded
      // answer to the tab instead of keeping a copy.
      expect(worker.getSentCount()).toBeGreaterThan(0);
      expect(worker.getInboundMessages()).toBe(worker.getSentCount());
      expect(worker.getOutboundPostMessages()).toBe(worker.getSentCount());
      expect(worker.getFrameAnswers()).toBeGreaterThan(0);
      expect(worker.getTransferredFrameAnswers()).toBe(
        worker.getFrameAnswers(),
      );

      // Restore the encrypted backup into a brand-new ChaCha20 sqlite3.wasm DB + blob store.
      const freshBlobs = createInMemoryEngineBlobStore();
      const freshHost = createCoLocatedRustEngineWorkerHost({
        backend: realSqliteWasmBackend,
        blobs: freshBlobs,
        nowMs: () => clockMs,
        wasmModule: wasmBytes,
      });
      try {
        const opened2 = await dispatchEngineRequest(freshHost, {
          method: "open",
          options: {
            ...TEST_OPEN_OPTIONS,
            dbName: "rust-engine-worker-test-2",
            key: "c".repeat(64),
            scopeKey: "scope-rust-2",
          },
        });
        expect(opened2.ok).toBe(true);
        const mig2 = await dispatchEngineRequest(freshHost, {
          method: "migrateSchema",
        });
        expect(mig2.ok).toBe(true);
        const restored = await dispatchEngineRequest(freshHost, {
          archiveBytes,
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
        const rawRestoredBlob = freshBlobs.readBlob("vault-blob-1");
        expect(rawRestoredBlob).not.toBeNull();
        const rawRestoredText = new TextDecoder("utf-8", {
          fatal: false,
        }).decode(rawRestoredBlob ?? new Uint8Array());
        expect(
          rawRestoredText.startsWith("tearleads.local-blob-store.encrypted.v2"),
        ).toBe(true);
        expect(rawRestoredText).not.toContain(
          new TextDecoder().decode(blobPayload),
        );
        const readBlob2 = await dispatchEngineRequest(freshHost, {
          method: "readBlob",
          storageKey: "vault-blob-1",
        });
        expect(readBlob2.ok).toBe(true);
        if (!readBlob2.ok || readBlob2.payload.kind !== "blobRead") {
          throw new Error("expected blobRead payload");
        }
        expect(readBlob2.payload.bytes).toEqual(blobPayload);

        const read2 = await dispatchEngineRequest(freshHost, {
          localId: "doc-1",
          method: "readDocument",
        });
        expect(read2.ok).toBe(true);
        if (!read2.ok || read2.payload.kind !== "documentRead") {
          throw new Error("expected documentRead payload");
        }
        expect(read2.payload.document.text).toContain("zero SQL IPC");

        const delete2 = await dispatchEngineRequest(freshHost, {
          method: "delete",
        });
        expect(delete2.ok).toBe(true);
        if (!delete2.ok || delete2.payload.kind !== "deleted") {
          throw new Error("expected deleted payload");
        }
        expect(freshHost.state.status).toBe("closed");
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
    const afterDispose = await dispatchEngineRequest(host, {
      method: "version",
    });
    expect(afterDispose.ok).toBe(false);
  });

  test("persistent opfs-sahpool store never receives plaintext blobs and decrypts across reopens with same key only", async () => {
    const persistentBlobs = createInMemoryEngineBlobStore();
    const deletedScopes: string[] = [];
    const persistentOpts: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: "rust-engine-persistent-blob-test",
      key: "d".repeat(64),
      persistence: "opfs-sahpool",
      scopeKey: "scope-persistent-blobs",
    };
    const secretBytes = new TextEncoder().encode(
      "PERSISTENT_OPFS_SECRET_PLAINTEXT_NEVER_STORED_RAW",
    );
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const host = createCoLocatedRustEngineWorkerHost({
      backend: {
        close: (db) => realSqliteWasmBackend.close(db),
        delete: (db) => realSqliteWasmBackend.delete(db),
        open: (opts) =>
          realSqliteWasmBackend.open({ ...opts, persistence: "memory" }),
      },
      blobs: () => persistentBlobs,
      deleteBlobs(scopeKey) {
        deletedScopes.push(scopeKey);
        persistentBlobs.clear();
      },
      runtimePeerSeed: "stable-device-seed-persistent",
      wasmModule: wasmBytes,
    });
    try {
      expect(
        (
          await dispatchEngineRequest(host, {
            method: "open",
            options: persistentOpts,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await dispatchEngineRequest(host, {
            bytes: secretBytes,
            method: "writeBlob",
            storageKey: "secret-doc-blob",
          })
        ).ok,
      ).toBe(true);

      // Raw persistent store MUST hold Tearleads v2 encrypted ciphertext, never plaintext.
      const raw = persistentBlobs.readBlob("secret-doc-blob");
      expect(raw).not.toBeNull();
      const rawText = new TextDecoder("utf-8", { fatal: false }).decode(
        raw ?? new Uint8Array(),
      );
      expect(
        rawText.startsWith("tearleads.local-blob-store.encrypted.v2"),
      ).toBe(true);
      expect(rawText).not.toContain("PERSISTENT_OPFS_SECRET_PLAINTEXT");

      // Reopen same scope with same key -> decrypts cleanly.
      expect((await dispatchEngineRequest(host, { method: "close" })).ok).toBe(
        true,
      );
      expect(
        (
          await dispatchEngineRequest(host, {
            method: "open",
            options: persistentOpts,
          })
        ).ok,
      ).toBe(true);
      const readSameKey = await dispatchEngineRequest(host, {
        method: "readBlob",
        storageKey: "secret-doc-blob",
      });
      expect(readSameKey.ok).toBe(true);
      if (!readSameKey.ok || readSameKey.payload.kind !== "blobRead") {
        throw new Error("expected blobRead payload");
      }
      expect(readSameKey.payload.bytes).toEqual(secretBytes);

      // Reopen same scope with a DIFFERENT key -> fails decryption.
      expect((await dispatchEngineRequest(host, { method: "close" })).ok).toBe(
        true,
      );
      expect(
        (
          await dispatchEngineRequest(host, {
            method: "open",
            options: { ...persistentOpts, key: "e".repeat(64) },
          })
        ).ok,
      ).toBe(true);
      const readWrongKey = await dispatchEngineRequest(host, {
        method: "readBlob",
        storageKey: "secret-doc-blob",
      });
      expect(readWrongKey.ok).toBe(false);

      expect((await dispatchEngineRequest(host, { method: "delete" })).ok).toBe(
        true,
      );
      expect(deletedScopes).toEqual(["scope-persistent-blobs"]);
      expect(persistentBlobs.readBlob("secret-doc-blob")).toBeNull();
    } finally {
      host.dispose();
    }
  });

  test("worker restoreBackup refuses unencrypted archive unless allowUnencrypted is true", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const host = createCoLocatedRustEngineWorkerHost({
      backend: realSqliteWasmBackend,
      wasmModule: wasmBytes,
    });
    try {
      expect(
        (
          await dispatchEngineRequest(host, {
            method: "open",
            options: TEST_OPEN_OPTIONS,
          })
        ).ok,
      ).toBe(true);
      expect(
        (await dispatchEngineRequest(host, { method: "migrateSchema" })).ok,
      ).toBe(true);
      const exported = await dispatchEngineRequest(host, {
        method: "exportBackup",
        options: { allowUnencrypted: true, includeBlobs: false },
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok || exported.payload.kind !== "backupExported") {
        throw new Error("expected backupExported");
      }
      const refused = await dispatchEngineRequest(host, {
        archiveBytes: exported.payload.result.bytes,
        method: "restoreBackup",
      });
      expect(refused.ok).toBe(false);
      const allowed = await dispatchEngineRequest(host, {
        archiveBytes: exported.payload.result.bytes,
        method: "restoreBackup",
        options: { allowUnencrypted: true },
      });
      expect(allowed.ok).toBe(true);
    } finally {
      host.dispose();
    }
  });
});
