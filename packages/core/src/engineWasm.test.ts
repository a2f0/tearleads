import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmSqliteDatabase,
} from "./engineWasm";
import { decodeUtf8, encodeUtf8, executeHostSqlJson } from "./engineWasmCodec";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../pkg/engine/tearleads_engine_wasm.wasm",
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

function createMemoryBlobStore(): EngineWasmBlobStore & {
  readonly map: Map<string, Uint8Array>;
} {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    readBlob(key) {
      return map.get(key) ?? null;
    },
    writeBlob(key, bytes) {
      map.set(key, bytes.slice());
    },
    deleteBlob(key) {
      map.delete(key);
    },
  };
}

function sha256Hex(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

describe("tearleads-engine-wasm (co-located worker WASM runtime)", () => {
  test("verifies zero wasm-bindgen imports and runs full schema, Loro, FTS5, calendar, and backup roundtrip", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const wasmModule = new WebAssembly.Module(wasmBytes);

    const importModules = new Set(
      WebAssembly.Module.imports(wasmModule).map((imp) => imp.module),
    );
    expect([...importModules].sort()).toEqual([
      "tearleads_host",
      "wasi_snapshot_preview1",
    ]);

    const exportNames = WebAssembly.Module.exports(wasmModule)
      .map((exp) => exp.name)
      .sort();
    expect(exportNames).toEqual([
      "memory",
      "tearleads_engine_alloc",
      "tearleads_engine_call",
      "tearleads_engine_free",
      "tearleads_engine_proto_call",
      "tearleads_engine_result_len",
      "tearleads_engine_version_len",
      "tearleads_engine_version_ptr",
    ]);

    const db = new Database(":memory:");
    const blobs = createMemoryBlobStore();
    let clockMs = 1_775_044_800_000;
    const host = createEngineWasmHost({
      blobs,
      database: createBunSqliteAdapter(db),
      nowMs: () => clockMs,
      wasmModule,
    });

    try {
      expect(host.state.status).toBe("ready");
      const ver = host.version();
      expect(ver.schemaVersion).toBe(27);
      expect(ver.tableCount).toBe(76);
      expect(ver.registeredKinds).toContain("note");
      expect(ver.registeredKinds).toContain("env_file");
      expect(ver.registeredKinds).toContain("calendar");

      const mig = host.migrateSchema();
      expect(mig.schemaVersion).toBe(27);
      expect(mig.tableCount).toBe(76);

      host.upsertContainer({
        displayName: "Projects",
        effectiveAccessLevel: "admin",
        id: "ctr-proj",
        organizationId: "org-1",
      });
      const containers = host.listContainers("org-1");
      expect(containers).toHaveLength(1);
      expect(containers[0]?.displayName).toBe("Projects");

      const attBytes = new TextEncoder().encode("co-located-wasm-attachment");
      host.writeBlob("blob-key-wasm-1", attBytes);
      // Underlying raw blob store must hold Tearleads v2 ciphertext, never plaintext.
      const rawStored = blobs.readBlob("blob-key-wasm-1");
      expect(rawStored).not.toBeNull();
      const rawText = new TextDecoder("utf-8", { fatal: false }).decode(
        rawStored ?? new Uint8Array(),
      );
      expect(
        rawText.startsWith("tearleads.local-blob-store.encrypted.v2"),
      ).toBe(true);
      expect(rawText).not.toContain("co-located-wasm-attachment");
      expect(host.readBlob("blob-key-wasm-1")).toEqual(attBytes);
      expect(host.readBlob("missing-blob")).toBeNull();

      // Attachment projection with mismatched SHA-256 must be rejected.
      expect(() =>
        host.saveDocument({
          attachments: [
            {
              byteLength: attBytes.byteLength,
              contentSha256: "0".repeat(64),
              name: "readme.txt",
              slotId: "slot-bad",
              storageKey: "blob-key-wasm-1",
            },
          ],
          localId: "doc-bad-att",
        }),
      ).toThrow("[integrity_error]");

      const saved = host.saveDocument({
        attachments: [
          {
            blobId: "blob-1",
            byteLength: attBytes.byteLength,
            contentSha256: sha256Hex(attBytes),
            mimeType: "text/plain",
            name: "readme.txt",
            slotId: "slot-1",
            storageKey: "blob-key-wasm-1",
          },
        ],
        containerId: "ctr-proj",
        documentId: "srv-note-1",
        documentKind: "note",
        localId: "doc-1",
        organizationId: "org-1",
        text: "Co-Located Worker\n\nSynchronous SQLite inside one worker.",
      });
      expect(saved.title).toBe("Co-Located Worker");
      expect(saved.searchIndexed).toBe(true);

      // Edit the existing note and verify Loro update delta merges cleanly.
      clockMs += 2_000;
      const updated = host.saveDocument({
        localId: "doc-1",
        organizationId: "org-1",
        text: "Co-Located Worker\n\nUpdated synchronously with zero postMessage.",
      });
      expect(updated.queuedUpdateId).not.toBe(saved.queuedUpdateId);

      const readBack = host.readDocument("doc-1");
      expect(readBack.text).toContain("zero postMessage");
      expect(readBack.attachments).toHaveLength(1);

      // Secret env_file MUST NOT leak values into FTS5 search.
      host.saveDocument({
        containerId: "ctr-proj",
        documentKind: "env_file",
        fields: { fileName: "prod.env" },
        localId: "doc-env",
        organizationId: "org-1",
        rows: [
          {
            fields: { key: "DB_PASSWORD", value: "top_secret_pw_xyz987" },
            id: "row-1",
          },
        ],
      });
      expect(host.searchDocuments("postMessage")).toEqual(["doc-1"]);
      expect(host.searchDocuments("top_secret_pw_xyz987")).toEqual([]);
      expect(() => host.readDocument("does-not-exist")).toThrow("[not_found]");
      expect(() => host.listContainers("")).toThrow("[invalid_params]");
      expect(() =>
        host.exportBackup({ kdfIterations: 0, password: "pw" }),
      ).toThrow("[invalid_params]");
      expect(() => host.exportBackup({ password: "" })).toThrow(
        "[invalid_params]",
      );

      // Calendar event projection + range query.
      host.saveDocument({
        containerId: "ctr-proj",
        documentKind: "calendar",
        fields: { name: "Roadmap" },
        localId: "doc-cal",
        organizationId: "org-1",
        rows: [
          {
            fields: {
              allDay: "true",
              endDate: "2026-06-15",
              startDate: "2026-06-15",
              title: "Ship Browser Worker",
            },
            id: "ev-1",
          },
        ],
      });
      const events = host.queryCalendar("2026-06-01", "2026-06-30");
      expect(events.map((e) => e.title)).toEqual(["Ship Browser Worker"]);
      expect(host.listDocuments("ctr-proj")).toHaveLength(3);

      // Export encrypted .tbu v19 archive and restore into a brand-new SQLite DB + blob store.
      const exported = host.exportBackup({
        includeBlobs: true,
        kdfIterations: 1_000,
        password: "test-worker-backup-pw",
        signingFingerprint: "a".repeat(64),
      });
      expect(exported.blobCount).toBe(1);
      expect(() => host.inspectBackup(exported.bytes, "wrong-pw")).toThrow();
      const inspected = host.inspectBackup(
        exported.bytes,
        "test-worker-backup-pw",
      );
      expect(inspected.encrypted).toBe(true);
      expect(inspected.signingFingerprint).toBe("a".repeat(64));

      const freshDb = new Database(":memory:");
      const freshBlobs = createMemoryBlobStore();
      const freshHost = createEngineWasmHost({
        blobs: freshBlobs,
        database: createBunSqliteAdapter(freshDb),
        nowMs: () => clockMs,
        wasmModule,
      });
      try {
        freshHost.migrateSchema();
        const restored = freshHost.restoreBackup(exported.bytes, {
          password: "test-worker-backup-pw",
          trustDomain: "https://api.tearleads.com",
        });
        expect(restored.restoredBlobCount).toBe(1);
        const rawRestored = freshBlobs.readBlob("blob-key-wasm-1");
        expect(rawRestored).not.toBeNull();
        const rawRestoredText = new TextDecoder("utf-8", {
          fatal: false,
        }).decode(rawRestored ?? new Uint8Array());
        expect(
          rawRestoredText.startsWith("tearleads.local-blob-store.encrypted.v2"),
        ).toBe(true);
        expect(rawRestoredText).not.toContain("co-located-wasm-attachment");
        expect(freshHost.readBlob("blob-key-wasm-1")).toEqual(attBytes);
        expect(freshHost.readDocument("doc-1").text).toContain(
          "zero postMessage",
        );
        expect(freshHost.searchDocuments("postMessage")).toEqual(["doc-1"]);

        // Tampering raw ciphertext causes readBlob to reject authentication.
        const tampered = (rawRestored ?? new Uint8Array()).slice();
        tampered[tampered.length - 1] =
          (tampered[tampered.length - 1] ?? 0) ^ 0xff;
        freshBlobs.writeBlob("blob-key-wasm-1", tampered);
        expect(() => freshHost.readBlob("blob-key-wasm-1")).toThrow(
          "[blob_error]",
        );
      } finally {
        freshHost.dispose();
        freshDb.close();
      }
    } finally {
      host.dispose();
      db.close();
    }

    expect(host.state.status).toBe("disposed");
    expect(() => host.version()).toThrow("not ready (status: disposed)");
  });

  test("refuses WASM modules with unexpected import modules", () => {
    // Minimal valid WebAssembly module importing `(import "env" "leak" (func))`.
    const unexpectedImportWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60,
      0x00, 0x00, 0x02, 0x0c, 0x01, 0x03, 0x65, 0x6e, 0x76, 0x04, 0x6c, 0x65,
      0x61, 0x6b, 0x00, 0x00,
    ]);
    const db = new Database(":memory:");
    try {
      expect(() =>
        createEngineWasmHost({
          blobs: createMemoryBlobStore(),
          database: createBunSqliteAdapter(db),
          wasmModule: unexpectedImportWasm,
        }),
      ).toThrow('unexpected import "env.leak"');
    } finally {
      db.close();
    }
  });

  test("SQL codec handles REAL columns, i64 extremes, and reports rowsAffected=0 on SELECT", () => {
    const db = new Database(":memory:", { safeIntegers: true });
    try {
      let staleChanges = 7;
      let totalChanges = 7;
      const adapter: EngineWasmSqliteDatabase = {
        changes: (total) => (total ? totalChanges : staleChanges),
        exec(sql, options) {
          const stmt = db.query(sql);
          const binds = (options?.bind ?? []) as ReadonlyArray<
            string | number | bigint | Uint8Array | null
          >;
          if (stmt.columnNames.length > 0) {
            options?.columnNames?.push(...stmt.columnNames);
            const rows = stmt.values(...binds);
            for (const row of rows) {
              options?.resultRows?.push(row as unknown[]);
            }
          } else {
            const res = stmt.run(...binds);
            staleChanges = Number(res.changes);
            totalChanges += staleChanges;
          }
        },
      };
      const exec = (sql: string, bindings: unknown[] = []) =>
        JSON.parse(
          decodeUtf8(
            executeHostSqlJson(
              adapter,
              encodeUtf8(JSON.stringify({ bindings, sql })),
            ),
          ),
        );

      expect(
        exec("CREATE TABLE nums (id INTEGER PRIMARY KEY, f REAL, big INTEGER)")
          .ok,
      ).toBe(true);
      expect(
        exec("INSERT INTO nums (id, f, big) VALUES (?1, ?2, ?3)", [
          { t: "i", v: "1" },
          { t: "r", v: 3.25 },
          { t: "i", v: "9007199254740993" },
        ]).rowsAffected,
      ).toBe(1);
      expect(
        exec("INSERT INTO nums (id, f, big) VALUES (?1, ?2, ?3)", [
          { t: "i", v: "2" },
          { t: "r", v: 3.0 },
          { t: "i", v: "-9007199254740993" },
        ]).rowsAffected,
      ).toBe(1);

      // Even when db.changes(false) holds the previous DML count (1), SELECT, WITH ... SELECT,
      // SAVEPOINT/RELEASE, and PRAGMA report rowsAffected = 0 via changes(true) delta.
      const selected = exec("SELECT id, f, big FROM nums ORDER BY id ASC");
      expect(selected.ok).toBe(true);
      expect(selected.rowsAffected).toBe(0);
      expect(
        exec("WITH cte AS (SELECT id FROM nums) SELECT id FROM cte")
          .rowsAffected,
      ).toBe(0);
      expect(exec("SAVEPOINT sp_test").rowsAffected).toBe(0);
      expect(exec("RELEASE SAVEPOINT sp_test").rowsAffected).toBe(0);
      expect(exec("PRAGMA user_version").rowsAffected).toBe(0);
      expect(selected.rows).toEqual([
        [
          { t: "i", v: "1" },
          { t: "r", v: 3.25 },
          { t: "i", v: "9007199254740993" },
        ],
        [
          { t: "i", v: "2" },
          { t: "i", v: "3" },
          { t: "i", v: "-9007199254740993" },
        ],
      ]);
    } finally {
      db.close();
    }
  });

  test("rejects invalid blobEncryption key length and exposes step-driven sync methods", async () => {
    const db = new Database(":memory:", { safeIntegers: true });
    try {
      const wasmBytes = await readFile(ENGINE_WASM_PATH);
      expect(() =>
        createEngineWasmHost({
          blobEncryption: { key: new Uint8Array(12), namespace: "ns" },
          blobs: createMemoryBlobStore(),
          database: createBunSqliteAdapter(db),
          wasmModule: wasmBytes,
        }),
      ).toThrow(/32-byte/i);

      const host = createEngineWasmHost({
        blobs: createMemoryBlobStore(),
        database: createBunSqliteAdapter(db),
        nowMs: () => 1_750_000_000_000,
        wasmModule: wasmBytes,
      });
      try {
        host.migrateSchema();
        const init = host.syncInit({
          apiOrigin: "https://api.example.test",
          deviceId: "dev-1",
          userId: "user-1",
        });
        expect(init.lifecycle).toBe("active");
        expect(init.authenticated).toBe(false);
        const set = host.syncSetSession({
          issuedAtMs: 1_750_000_000_000,
          token: "tok",
          userId: "user-1",
        });
        expect(set.lifecycle).toBe("active");
        expect(set.authenticated).toBe(true);
        host.syncRequestCrawl();
        const stepped = host.syncStep();
        expect(stepped.effects.some((e) => e.type === "sendHttp")).toBe(true);
        const loggedOut = host.syncLogout();
        expect(loggedOut.lifecycle).toBe("logged_out");
      } finally {
        host.dispose();
      }
    } finally {
      db.close();
    }
  });
});
