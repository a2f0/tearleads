import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEngineProtoClients,
  NativeEngineError,
  openNativeMemoryEngine,
  openNativePersistentEngine,
} from "./native";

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
      expect(() => engine.syncQueryContainerProjections(["root-1"])).toThrow(
        /org_sync_paused/,
      );
      expect(engine.setOrgSyncPause("org-1", false).paused).toBe(false);
      const fetchStart = engine.syncQueryContainerProjections(["root-1"]);
      expect(fetchStart.pendingHttpRequestId).not.toBeNull();
      const reqId = fetchStart.pendingHttpRequestId ?? 0;
      const delivered = engine.syncDeliverHttpResponse(reqId, {
        body: new TextEncoder().encode(
          JSON.stringify({
            bundles: {},
            omittedBundles: [],
            policyEvidenceByOrganization: {},
            results: [
              {
                containerId: "root-1",
                failure: { code: "not_found", error: "missing", status: 404 },
              },
            ],
          }),
        ),
        headers: [{ name: "content-type", value: "application/json" }],
        status: 200,
      });
      expect(delivered.lastWorkflowResult).toMatchObject({
        kind: "containerProjectionsQuery",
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
    const dbFile = join(dir, "vault.sqlite");
    const blobDir = join(dir, "blobs");
    const storeKey = new Uint8Array(32).fill(0x55);
    const blobKey = new Uint8Array(32).fill(0x66);
    let writable = true;
    let blockedGuardCalls = 0;
    try {
      mkdirSync(blobDir, { recursive: true });
      const engine = openNativePersistentEngine(dbFile, storeKey, blobDir, {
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
});
