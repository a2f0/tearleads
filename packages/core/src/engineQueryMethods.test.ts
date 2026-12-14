import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { dirtyEngineSlicesForMethod } from "./engineSliceHelpers";
import {
  createEngineWasmHost,
  type EngineWasmBlobStore,
  type EngineWasmSqliteDatabase,
} from "./engineWasm";
import { isNativeLibraryAvailable, openNativeMemoryEngine } from "./native";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../pkg/engine/tearleads_engine_wasm.wasm",
);

function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  let lastChanges = 0;
  let totalChanges = 0;
  return {
    changes(total) {
      return total ? totalChanges : lastChanges;
    },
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
  };
}

function createMemoryBlobStore(): EngineWasmBlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    deleteBlob(key) {
      map.delete(key);
    },
    readBlob(key) {
      return map.get(key) ?? null;
    },
    writeBlob(key, bytes) {
      map.set(key, bytes.slice());
    },
  };
}

describe("@tearleads/core EngineQueryMethods and dirty slices", () => {
  test("exercises query commands on tearleads_engine_wasm.wasm", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const db = new Database(":memory:");
    const host = createEngineWasmHost({
      blobEncryption: {
        key: new Uint8Array(32).fill(0x3c),
        namespace: "core-w6b-wasm",
      },
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      runtimePeerSeed: "core-w6b-wasm-peer",
      wasmModule: wasmBytes,
    });
    try {
      host.migrateSchema();
      const first = host.bootstrapLocalRootContainer({
        containerId: "ctr-root-wasm",
        organizationId: "org-wasm",
      });
      expect(first).toEqual({ containerId: "ctr-root-wasm", created: true });
      const second = host.bootstrapLocalRootContainer({
        containerId: "ctr-root-wasm",
        organizationId: "org-wasm",
      });
      expect(second).toEqual({ containerId: "ctr-root-wasm", created: false });

      const chars = host.getDatabaseCharacteristics();
      expect(chars.tableCount).toBeGreaterThan(10);
      expect(chars.totalRowCount).toBeGreaterThanOrEqual(2);

      const orgs = host.listLocalOrganizations();
      expect(orgs.some((o) => o.organizationId === "org-wasm")).toBe(true);

      host.saveDocument({
        containerId: "ctr-root-wasm",
        documentId: "srv-wasm-1",
        documentKind: "note",
        fields: { title: "WASM Query Note" },
        icon: "file-text",
        localId: "doc-wasm-1",
        organizationId: "org-wasm",
        text: "Rust WASM structured query check",
      });
      expect(host.getContainer("ctr-root-wasm")?.syncState).toBe("local-only");
      host.setContainerPrimaryDocument({
        containerId: "ctr-root-wasm",
        documentId: "srv-wasm-1",
      });
      const ctr = host.getContainer("ctr-root-wasm");
      expect(ctr?.primaryDocumentId).toBe("srv-wasm-1");
      expect(ctr?.syncState).toBe("local-only");

      host.upsertContainer({
        displayName: "Synced Folder",
        effectiveAccessLevel: "admin",
        id: "ctr-synced-wasm",
        localCreatedAt: "2026-04-01T00:00:00.000Z",
        localUpdatedAt: "2026-04-01T00:00:00.000Z",
        metadataDocumentId: "meta-synced-wasm",
        organizationId: "org-wasm",
        parentId: "ctr-root-wasm",
        rootLaneMember: true,
        serverCreatedAt: "2026-04-01T00:00:00.000Z",
        serverUpdatedAt: "2026-04-01T00:00:00.000Z",
      });
      expect(host.getContainer("ctr-synced-wasm")?.syncState).toBe("synced");
      host.renameContainer({
        containerId: "ctr-synced-wasm",
        name: "Synced Folder Renamed",
      });
      expect(host.getContainer("ctr-synced-wasm")?.syncState).toBe("pending");

      const loaded = host.loadDocumentSummary("doc-wasm-1");
      expect(loaded?.containerId).toBe("ctr-root-wasm");
      expect(loaded?.icon).toBe("file-text");
      expect(loaded?.effectiveAccessLevel).toBe("admin");

      const allDocs = host.listAllDocuments({ documentKind: "note" });
      expect(allDocs.totalCount).toBe(1);

      const detailed = host.searchDocumentsDetailed({
        query: "structured",
        scope: { kind: "global", organizationId: "org-wasm" },
      });
      expect(detailed.localIds).toEqual(["doc-wasm-1"]);
      expect(detailed.totalCount).toBe(1);

      const pending = host.listPendingWrites();
      expect(pending.queuedUpdates.length).toBeGreaterThanOrEqual(1);

      const thumb = host.recordBlobThumbnail({
        mimeType: "image/webp",
        status: "ready",
        storageKey: "blob-thumb-1",
      });
      expect(thumb.status).toBe("ready");
      expect(host.getBlobThumbnail("blob-thumb-1")?.mimeType).toBe(
        "image/webp",
      );
      expect(host.deleteBlobThumbnail("blob-thumb-1").deleted).toBe(true);
      expect(host.getBlobThumbnail("blob-thumb-1")).toBeNull();
    } finally {
      host.dispose();
      db.close();
    }
  });

  test.if(isNativeLibraryAvailable())(
    "matches query behavior on NativeEngineHost",
    () => {
      const host = openNativeMemoryEngine({
        blobEncryption: {
          key: new Uint8Array(32).fill(0x4d),
          namespace: "core-w6b-native",
        },
        runtimePeerSeed: "core-w6b-native-peer",
      });
      try {
        host.migrateSchema();
        const boot = host.bootstrapLocalRootContainer({
          containerId: "ctr-root-nat",
          organizationId: "org-nat",
        });
        expect(boot.created).toBe(true);
        const chars = host.getDatabaseCharacteristics();
        expect(chars.tableCount).toBeGreaterThan(10);
        expect(host.dismissLocalSyncNotice("missing-id").dismissed).toBe(false);
        const cal = host.queryCalendarDetailed({
          endDate: "2026-12-31",
          startDate: "2026-01-01",
        });
        expect(cal.items).toEqual([]);
        expect(cal.sources).toEqual([]);
      } finally {
        host.close();
      }
    },
  );

  test("dirtyEngineSlicesForMethod covers query commands and result hints", () => {
    expect(
      dirtyEngineSlicesForMethod("bootstrapLocalRootContainer", {
        created: true,
      }),
    ).toContain("explorer");
    expect(
      dirtyEngineSlicesForMethod("bootstrapLocalRootContainer", {
        created: false,
      }),
    ).toEqual([]);
    expect(
      dirtyEngineSlicesForMethod("dismissLocalSyncNotice", { dismissed: true }),
    ).toEqual(["sync-queues", "system-monitor"]);
    expect(
      dirtyEngineSlicesForMethod("dismissLocalSyncNotice", {
        dismissed: false,
      }),
    ).toEqual([]);
    expect(dirtyEngineSlicesForMethod("setIdentityAccountBinding")).toEqual([
      "runtime",
      "system-monitor",
    ]);
    expect(dirtyEngineSlicesForMethod("recordBlobThumbnail")).toEqual([
      "explorer",
      "document-session",
    ]);
    expect(dirtyEngineSlicesForMethod("syncPullDocumentPage")).toContain(
      "sync-queues",
    );
  });
});
