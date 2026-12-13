import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  createAsyncEngineHost,
  createEngineWasmHost,
  dirtyEngineSlicesForMethod,
  type EngineWasmBlobStore,
  type EngineWasmSqliteDatabase,
} from "./engineWasm";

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

describe("engine-wasm interactive sessions, history/blame, and backfill", () => {
  test("open, edit, inspect history/blame, backfill, and close over live WASM", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const db = new Database(":memory:");
    let fakeNowMs = 1_775_044_800_000;
    const host = createEngineWasmHost({
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      nowMs: () => fakeNowMs,
      runtimePeerSeed: "ts-test-seed",
      wasmModule: wasmBytes,
    });

    try {
      host.migrateSchema();
      host.upsertContainer({
        displayName: "Projects",
        effectiveAccessLevel: "admin",
        id: "c-proj",
        organizationId: "org-1",
      });

      const opened = host.openDocumentSession({
        containerId: "c-proj",
        createIfMissing: true,
        documentKind: "note",
        initialSeedTag: "ts-seed-v1",
        initialText: "Initial note body",
        localId: "doc-ts-1",
        organizationId: "org-1",
        userId: "user-1",
      });
      expect(opened.title).toBe("Initial note body");
      expect(opened.canWrite).toBe(true);
      expect(opened.hasPendingLocalWrites).toBe(true);

      // Advance host clock beyond Loro's 1s change merge interval so the edit forms a distinct stop.
      fakeNowMs += 5_000;
      const staged = host.applyDocumentSessionEdit({
        commitMode: "stageOnly",
        edit: {
          deleteLen: 4,
          encoding: "utf16",
          insert: "draft",
          kind: "spliceText",
          pos: 13,
        },
        localId: "doc-ts-1",
      });
      expect(staged.text).toBe("Initial note draft");
      expect(staged.unsavedLocalEdits).toBe(true);

      const flushed = host.applyDocumentSessionEdit({
        action: "flush",
        localId: "doc-ts-1",
      });
      expect(flushed.unsavedLocalEdits).toBe(false);
      expect(flushed.queuedUpdateId).not.toBeNull();

      const hist0 = host.inspectDocumentHistory({
        includeFoundingUpdate: true,
        localId: "doc-ts-1",
      });
      expect(hist0.stopCount).toBeGreaterThanOrEqual(2);
      expect(hist0.foundingUpdate?.seedTag).toBe("ts-seed-v1");
      const peerId = hist0.stops[0]?.peerId;
      expect(peerId).toBeDefined();

      const histFull = host.inspectDocumentHistory({
        attributionSegments: peerId
          ? [
              {
                authorityKind: "direct",
                endCounter: 1000,
                peerId,
                startCounter: 0,
                writerKeyFingerprint: "fp-u1",
                writerUserId: "user-1",
              },
            ]
          : [],
        includeBlame: true,
        includeDiff: true,
        localId: "doc-ts-1",
        stopIndex: hist0.stopCount - 1,
      });
      expect(histFull.view?.text).toBe("Initial note draft");
      expect(histFull.blame?.textBlame?.writers[0]?.writerUserId).toBe(
        "user-1",
      );

      db.exec('DELETE FROM "document_search_content"');
      const probe = host.runIndexBackfillBatch({ readOnly: true });
      expect(probe.done).toBe(false);
      expect(probe.remainingDocuments).toBe(1);

      const ran = host.runIndexBackfillBatch({ batchLimit: 5 });
      expect(ran.processedDocuments).toBe(1);
      expect(ran.done).toBe(true);
      expect(
        dirtyEngineSlicesForMethod("runIndexBackfillBatch", probe),
      ).toEqual([]);
      expect(dirtyEngineSlicesForMethod("runIndexBackfillBatch", ran)).toEqual([
        "explorer",
        "calendar",
        "system-monitor",
      ]);
      expect(host.searchDocuments("draft")).toEqual(["doc-ts-1"]);

      const closedFirst = host.closeDocumentSession("doc-ts-1");
      expect(closedFirst).toEqual({
        closed: true,
        discardedUnsavedEdits: false,
        localId: "doc-ts-1",
      });
      expect(host.closeDocumentSession("doc-ts-1")).toEqual({
        closed: false,
        discardedUnsavedEdits: false,
        localId: "doc-ts-1",
      });
    } finally {
      host.dispose();
      db.close();
    }
  });

  test("async host forwards session and backfill methods cleanly", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    const asyncHost = createAsyncEngineHost(async (method, params) => {
      calls.push({ method, params });
      if (method === "closeDocumentSession") {
        return {
          closed: true,
          discardedUnsavedEdits: Boolean(Reflect.get(params, "discardUnsaved")),
          localId: String(Reflect.get(params, "localId") ?? ""),
        };
      }
      if (method === "deleteContainers") {
        return { deletedCount: 1, retainedSessionIds: ["doc-retained"] };
      }
      if (method === "runIndexBackfillBatch") {
        return {
          done: true,
          failedDocuments: 0,
          nextDocumentCursor: null,
          processedContainers: 0,
          processedDocuments: 2,
          prunedContainerOrphans: 0,
          prunedDocumentOrphans: 0,
          remainingContainers: 0,
          remainingDocuments: 0,
        };
      }
      throw new Error(`unexpected method ${method}`);
    }, "async-seed");

    const closeRes = await asyncHost.closeDocumentSession("doc-a", {
      discardUnsaved: true,
    });
    expect(closeRes).toEqual({
      closed: true,
      discardedUnsavedEdits: true,
      localId: "doc-a",
    });
    const bfRes = await asyncHost.runIndexBackfillBatch({ batchLimit: 4 });
    expect(bfRes.processedDocuments).toBe(2);
    expect(bfRes.done).toBe(true);
    const delRes = await asyncHost.deleteContainers(["ctr-1"]);
    expect(delRes).toEqual({
      deletedCount: 1,
      retainedSessionIds: ["doc-retained"],
    });
    expect(calls.map((c) => c.method)).toEqual([
      "closeDocumentSession",
      "runIndexBackfillBatch",
      "deleteContainers",
    ]);
  });

  test("dirtyEngineSlicesForMethod matches Rust gating for sessions and backfill", () => {
    expect(dirtyEngineSlicesForMethod("openDocumentSession")).toEqual([]);
    expect(
      dirtyEngineSlicesForMethod("openDocumentSession", { created: true }),
    ).toContain("explorer");
    expect(
      dirtyEngineSlicesForMethod("applyDocumentSessionEdit", {
        persisted: false,
      }),
    ).toEqual(["document-session"]);
    expect(
      dirtyEngineSlicesForMethod("applyDocumentSessionEdit", {
        documentKind: "contact",
        persisted: true,
      }),
    ).toContain("contacts");
    expect(dirtyEngineSlicesForMethod("applyDocumentSessionEdit")).toContain(
      "explorer",
    );
    expect(dirtyEngineSlicesForMethod("runIndexBackfillBatch")).toEqual([]);
    expect(
      dirtyEngineSlicesForMethod("runIndexBackfillBatch", {
        processedDocuments: 1,
      }),
    ).toEqual(["explorer", "calendar", "system-monitor"]);
    expect(
      dirtyEngineSlicesForMethod("runIndexBackfillBatch", {
        backfillChanged: true,
      }),
    ).toEqual(["explorer", "calendar", "system-monitor"]);
    expect(dirtyEngineSlicesForMethod("syncInstallCredentials")).toEqual([
      "runtime",
      "sync-queues",
      "system-monitor",
    ]);
  });

  test("syncInstallCredentials sets credentialsInstalled, defaults runtimePeerSeed, and clears on logout", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const db = new Database(":memory:");
    const host = createEngineWasmHost({
      blobs: createMemoryBlobStore(),
      database: createBunSqliteAdapter(db),
      runtimePeerSeed: "ts-creds-seed",
      wasmModule: wasmBytes,
    });
    const fakePubB64 = Buffer.from(new Uint8Array(2592).fill(1)).toString(
      "base64",
    );
    const fakeSecB64 = Buffer.from(new Uint8Array(4896).fill(2)).toString(
      "base64",
    );
    const badLenPubB64 = Buffer.from(new Uint8Array(32).fill(1)).toString(
      "base64",
    );
    try {
      host.migrateSchema();
      const initStatus = host.syncInit({
        apiOrigin: "https://api.example",
        deviceId: "dev-creds-1",
        userId: "user-creds-1",
      });
      expect(initStatus.credentialsInstalled).toBe(false);

      expect(() =>
        host.syncInstallCredentials({
          author: {
            organizationId: "org-1",
            signerDeviceId: "dev-creds-1",
            signerPublicKeyBase64: fakePubB64,
            signerSecretKeyBase64: fakeSecB64,
            signerUserId: "wrong-user",
          },
        }),
      ).toThrow(/invalid_params/);

      expect(() =>
        host.syncInstallCredentials({
          author: {
            organizationId: "org-1",
            signerDeviceId: "dev-creds-1",
            signerPublicKeyBase64: badLenPubB64,
            signerSecretKeyBase64: fakeSecB64,
            signerUserId: "user-creds-1",
          },
        }),
      ).toThrow(/invalid_params/);

      const installed = host.syncInstallCredentials({
        author: {
          organizationId: "org-1",
          signerDeviceId: "dev-creds-1",
          signerPublicKeyBase64: fakePubB64,
          signerSecretKeyBase64: fakeSecB64,
          signerUserId: "user-creds-1",
        },
      });
      expect(installed.credentialsInstalled).toBe(true);
      expect(host.syncStatus().credentialsInstalled).toBe(true);

      const loggedOut = host.syncLogout();
      expect(loggedOut.credentialsInstalled).toBe(false);
    } finally {
      host.dispose();
      db.close();
    }

    const calls: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    const asyncHost = createAsyncEngineHost(async (method, params) => {
      calls.push({ method, params });
      return {
        authenticated: true,
        credentialsInstalled: true,
        effects: [],
        lastWorkflowResult: null,
        lifecycle: "active",
        pendingAttachmentSyncs: [],
        pendingDocumentSyncs: [],
        pendingHttpRequestId: null,
        primaryAttention: null,
        realtimeState: "disconnected",
        treeReady: false,
      };
    }, "async-creds-seed");
    const author = {
      organizationId: "org-1",
      signerDeviceId: "dev-1",
      signerPublicKeyBase64: fakePubB64,
      signerSecretKeyBase64: fakeSecB64,
      signerUserId: "u-1",
    };
    const st1 = await asyncHost.syncInstallCredentials({ author });
    expect(st1.credentialsInstalled).toBe(true);
    expect(Reflect.get(calls[0]?.params ?? {}, "runtimePeerSeed")).toBe(
      "async-creds-seed",
    );

    await asyncHost.syncInstallCredentials({
      author,
      runtimePeerSeed: "explicit-override-seed",
    });
    expect(Reflect.get(calls[1]?.params ?? {}, "runtimePeerSeed")).toBe(
      "explicit-override-seed",
    );
  });
});
