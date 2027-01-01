import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEngineProtoClients,
  NativeEngineError,
  openNativeMemoryEngine,
  openNativePersistentEngine,
} from "../native";

describe("@tearleads/core/native unified Rust engine", () => {
  test("memory engine executes full container, document, contact, org pause, and sync workflows", () => {
    const engine = openNativeMemoryEngine({
      runtimePeerSeed: "native-ts-test-seed",
    });
    try {
      const info = engine.version();
      expect(info.tableCount).toBeGreaterThan(0);
      const migrated = engine.migrateSchema();
      expect(migrated.tableCount).toBe(info.tableCount);

      expect(
        engine.upsertContainer({
          displayName: "Projects Root",
          id: "root-1",
          organizationId: "org-1",
        }),
      ).toEqual({ id: "root-1" });
      expect(engine.getContainer("root-1")?.displayName).toBe("Projects Root");
      expect(
        engine.getSliceSnapshot("explorer", { searchQuery: "Projects" }).state
          .searchContainerIds,
      ).toEqual(["root-1"]);

      const saved = engine.saveDocument({
        containerId: "root-1",
        documentId: "srv-contact-grace",
        documentKind: "contact",
        fields: { firstName: "Grace", lastName: "Hopper" },
        localId: "contact-grace",
        organizationId: "org-1",
      });
      expect(saved.contactProjected).toBe(true);
      expect(engine.listContacts().map((c) => c.firstName)).toEqual(["Grace"]);
      expect(engine.listDocumentHistory("contact-grace")).toHaveLength(1);

      engine.upsertContainer({
        displayName: "Second Folder",
        id: "ctr-2",
        organizationId: "org-1",
        parentId: "root-1",
      });
      engine.relinkDocument({
        addContainerIds: ["ctr-2"],
        localId: "contact-grace",
      });
      expect(engine.listDocumentContainerLinks("srv-contact-grace")).toEqual([
        "ctr-2",
        "root-1",
      ]);
      // "root-1" stays the primary container in document_projection.
      expect(engine.listDocuments("root-1").map((d) => d.localId)).toEqual([
        "contact-grace",
      ]);

      const pauseRes = engine.setOrgSyncPause("org-1", true);
      expect(pauseRes.paused).toBe(true);
      expect(engine.listOrgSyncPauses().pausedOrganizationIds).toEqual([
        "org-1",
      ]);
      expect(engine.getOrgReadModel("org-1").paused).toBe(true);

      const syncInit = engine.syncInit({
        apiOrigin: "https://api.example",
        deviceId: "dev-1",
        userId: "user-1",
      });
      expect(syncInit.lifecycle).toBe("active");
      engine.syncSetSession({
        issuedAtMs: 1_775_044_800_000,
        token: "tok-1",
        userId: "user-1",
      });
      expect(() =>
        engine.remoteContainerMutation({
          containerId: "root-1",
          operation: "readFolderAccess",
        }),
      ).toThrow(/org_sync_paused/);
      expect(engine.setOrgSyncPause("org-1", false).paused).toBe(false);
      const fetchStart = engine.remoteAuthWorkflow({
        operation: "listSessions",
      });
      expect(fetchStart.pendingHttpRequestId).not.toBeNull();
      const reqId = fetchStart.pendingHttpRequestId ?? 0;
      const delivered = engine.syncDeliverHttpResponse(reqId, {
        body: new TextEncoder().encode(JSON.stringify({ sessions: [] })),
        headers: [{ name: "content-type", value: "application/json" }],
        status: 200,
      });
      expect(delivered.lastWorkflowResult).toMatchObject({
        data: { sessions: [] },
        kind: "remoteAuthWorkflow",
        ok: true,
      });
      // Workflow result is one-shot (not re-sent on subsequent syncStatus ticks).
      expect(engine.syncStatus().lastWorkflowResult).toBeNull();

      // Unsynced local edit blocks non-forced delete; force: true discards it cleanly.
      expect(() => engine.deleteDocument("contact-grace")).toThrow(
        /pending_local_writes/,
      );
      const deleted = engine.deleteDocument("contact-grace", { force: true });
      expect(deleted.deleted).toBe(true);
      expect(deleted.failedBlobKeys).toEqual([]);
      expect(engine.deleteContainer("ctr-2")).toMatchObject({ deleted: true });
    } finally {
      engine.close();
    }

    expect(() => engine.version()).toThrow(NativeEngineError);
  });

  test("persistent engine propagates assertWritable lock-loss errors through engine_proto_call", () => {
    class CustomLockLostError extends Error {
      constructor() {
        super("store write lock lost");
        this.name = "CustomLockLostError";
      }
    }
    const dir = mkdtempSync(join(tmpdir(), "tearleads-native-engine-guard-"));
    const blobDir = join(dir, "blobs");
    const storeKey = new Uint8Array(32).fill(0x55);
    const blobKey = new Uint8Array(32).fill(0x66);
    let writable = true;
    let blockedGuardCalls = 0;
    const openGuarded = (fileName: string) =>
      openNativePersistentEngine(join(dir, fileName), storeKey, blobDir, {
        assertWritable: () => {
          if (!writable) {
            blockedGuardCalls += 1;
            throw new CustomLockLostError();
          }
        },
        blobEncryption: { key: blobKey, namespace: "guard-test" },
        runtimePeerSeed: "guard-seed",
      });
    try {
      mkdirSync(blobDir, { recursive: true });
      const engine = openGuarded("vault.sqlite");
      try {
        engine.migrateSchema();
        const proto = createEngineProtoClients(engine.protoTransport());
        writable = false;
        expect(() =>
          engine.saveDocument({
            containerId: "ctr-1",
            localId: "blocked-write",
            text: "should fail with CustomLockLostError",
          }),
        ).toThrow(CustomLockLostError);
        expect(() =>
          proto.blobs.writeBlob({
            data: new Uint8Array([1, 2, 3]),
            storageKey: "blocked/proto-blob",
          }),
        ).toThrow(CustomLockLostError);
        expect(() => openGuarded("blocked.sqlite")).toThrow(
          CustomLockLostError,
        );
        const beforeClear = blockedGuardCalls;
        expect(beforeClear).toBeGreaterThan(0);
        // ClearSession performs best-effort staging cleanup; after lock loss it
        // must still succeed over Protobuf.
        expect(proto.system.clearSession({}).cleared).toBe(true);
        expect(blockedGuardCalls).toBeGreaterThan(beforeClear);
      } finally {
        engine.close();
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test("persistent engine survives reopen with encrypted SQLite and HMAC-named disk blobs", () => {
    const dir = mkdtempSync(join(tmpdir(), "tearleads-native-engine-ts-"));
    const dbFile = join(dir, "vault.sqlite");
    const blobDir = join(dir, "blobs");
    const storeKey = new Uint8Array(32).fill(0x33);
    const blobKey = new Uint8Array(32).fill(0x77);
    const payload = new TextEncoder().encode("top-secret-blob-content");

    try {
      mkdirSync(blobDir, { recursive: true });

      const first = openNativePersistentEngine(dbFile, storeKey, blobDir, {
        blobEncryption: { key: blobKey, namespace: "persist-test" },
        runtimePeerSeed: "persist-seed-1",
      });
      try {
        first.migrateSchema();
        first.saveDocument({
          containerId: "ctr-1",
          localId: "note-1",
          text: "persisted note via native C ABI",
        });
        first.writeBlob("att-1", payload);
      } finally {
        first.close();
      }

      const second = openNativePersistentEngine(dbFile, storeKey, blobDir, {
        blobEncryption: { key: blobKey, namespace: "persist-test" },
        runtimePeerSeed: "persist-seed-1",
      });
      try {
        expect(second.readDocument("note-1").text).toBe(
          "persisted note via native C ABI",
        );
        expect(second.readBlob("att-1")).toEqual(payload);
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test("refuses enableNativeSync when a single-threaded JS assertWritable guard is installed", () => {
    const dir = mkdtempSync(join(tmpdir(), "tearleads-native-sync-guard-"));
    const blobDir = join(dir, "blobs");
    try {
      mkdirSync(blobDir, { recursive: true });
      const engine = openNativePersistentEngine(
        join(dir, "vault.sqlite"),
        new Uint8Array(32).fill(0x22),
        blobDir,
        {
          assertWritable: () => undefined,
          blobEncryption: {
            key: new Uint8Array(32).fill(0x44),
            namespace: "sync-guard",
          },
        },
      );
      try {
        expect(() => engine.enableNativeSync({ enabled: true })).toThrow(
          /single-threaded JS assertWritable guard/,
        );
      } finally {
        engine.close();
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test("enableNativeSync drives real HTTP effects in Rust and pollEventsJson drains push events", async () => {
    const seenAuthHeaders: string[] = [];
    const server = Bun.serve({
      fetch: (req) => {
        seenAuthHeaders.push(req.headers.get("authorization") ?? "");
        return new URL(req.url).pathname === "/auth/sessions"
          ? Response.json({ sessions: [] })
          : new Response("Not found", { status: 404 });
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const engine = openNativeMemoryEngine({
      runtimePeerSeed: "native-sync-e2e-seed",
    });
    try {
      engine.migrateSchema();
      const enabled = engine.enableNativeSync({
        apiOrigin: server.url.origin,
        enabled: true,
        httpTimeoutMs: 5_000,
      });
      expect(enabled.ok).toBe(true);
      expect(enabled.epoch).toBeGreaterThanOrEqual(1);

      engine.syncInit({
        apiOrigin: server.url.origin,
        deviceId: "dev-native-1",
        userId: "user-native-1",
      });
      engine.syncSetSession({
        issuedAtMs: 1_775_044_800_000,
        token: "native-tok-1",
        userId: "user-native-1",
      });
      expect(
        engine.remoteAuthWorkflow({ operation: "listSessions" })
          .pendingHttpRequestId,
      ).not.toBeNull();

      const collectedTypes: string[] = [];
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !collectedTypes.includes("syncStatus")) {
        const parsed = JSON.parse(engine.pollEventsJson(enabled.epoch, 0)) as {
          readonly closed: boolean;
          readonly epoch: number;
          readonly events: ReadonlyArray<{ readonly type: string }>;
        };
        expect(parsed.closed).toBe(false);
        expect(parsed.epoch).toBe(enabled.epoch);
        collectedTypes.push(...parsed.events.map((ev) => ev.type));
        if (!collectedTypes.includes("syncStatus")) {
          await Bun.sleep(10);
        }
      }

      expect(seenAuthHeaders).toContain("Bearer native-tok-1");
      expect(collectedTypes).toContain("httpMetric");
      expect(collectedTypes).toContain("syncStatus");

      engine.syncLogout();
      const logoutDeadline = Date.now() + 2_000;
      while (Date.now() < logoutDeadline) {
        const st = engine.syncStatus();
        if (
          st.lifecycle === "logged_out" &&
          (st.activeHttpRequestIds?.length ?? 0) === 0 &&
          (st.realtimeState === "disconnected" || st.realtimeState === "closed")
        ) {
          break;
        }
        await Bun.sleep(10);
      }
      expect(engine.enableNativeSync({ enabled: false })).toEqual({
        epoch: 0,
        ok: true,
      });
      expect(
        (
          JSON.parse(engine.pollEventsJson(enabled.epoch, 0)) as {
            readonly closed: boolean;
          }
        ).closed,
      ).toBe(true);
    } finally {
      engine.close();
      await server.stop(true);
    }
  });
});
