import { describe, expect, test } from "bun:test";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "../coLocatedRustEngineWorker";
import type { CoLocatedEngineOpenOptions } from "../protocol";
import {
  buildTrappingEngineWasm,
  createFakeDb,
  createTrackingBackend,
  dispatchEngineRequest,
} from "./coLocatedRustEngine.testUtils";

const TEST_OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-engine-delete-policy-test",
  key: "a".repeat(64),
  persistence: "memory",
  scopeKey: "scope-rust-delete",
};

const trappingModule = buildTrappingEngineWasm();

describe("coLocatedRustEngineWorker delete scope and persistence policy", () => {
  test("open A -> open B fails never deletes A; explicit delete(B) purges B only", async () => {
    const openedNames: string[] = [];
    const deletedNames: string[] = [];
    const deletedBlobScopes: string[] = [];
    const dbNames = new WeakMap<object, string>();
    const backend = {
      async open(opts: CoLocatedEngineOpenOptions) {
        openedNames.push(opts.dbName);
        if (
          opts.dbName === "db-B" &&
          openedNames.filter((n) => n === "db-B").length === 1
        ) {
          throw new Error("corrupt db-B");
        }
        const db = createFakeDb();
        dbNames.set(db, opts.dbName);
        return db;
      },
      async close() {},
      async delete(db: object | null) {
        deletedNames.push(db ? (dbNames.get(db) ?? "unknown") : "null");
      },
    };
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs: () => createInMemoryEngineBlobStore(),
      deleteBlobs(scopeKey) {
        deletedBlobScopes.push(scopeKey);
      },
      wasmModule: trappingModule,
    });
    expect(
      (
        await dispatchEngineRequest(host, {
          id: 1,
          method: "open",
          options: {
            ...TEST_OPEN_OPTIONS,
            dbName: "db-A",
            scopeKey: "scope-A",
          },
        })
      ).ok,
    ).toBe(true);
    const failedB = await dispatchEngineRequest(host, {
      id: 2,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, dbName: "db-B", scopeKey: "scope-B" },
    });
    expect(failedB.ok).toBe(false);

    // Bare delete after failed open B MUST refuse rather than deleting A.
    const bareDelete = await dispatchEngineRequest(host, {
      id: 3,
      method: "delete",
    });
    expect(bareDelete.ok).toBe(false);
    expect(deletedNames).toEqual([]);
    expect(deletedBlobScopes).toEqual([]);

    // Explicit delete(B) deletes B only and leaves A completely untouched.
    const explicitDeleteB = await dispatchEngineRequest(host, {
      id: 4,
      method: "delete",
      options: { ...TEST_OPEN_OPTIONS, dbName: "db-B", scopeKey: "scope-B" },
    });
    expect(explicitDeleteB.ok).toBe(true);
    expect(deletedNames).toEqual(["db-B"]);
    expect(deletedBlobScopes).toEqual(["scope-B"]);
    host.dispose();
  });

  test("cross-scope delete(B) never wipes static store pinned to A; opaque stores stay pinned; persistent opens enforce policy", async () => {
    const staticBlobsA = createInMemoryEngineBlobStore();
    staticBlobsA.writeBlob("k-a", new Uint8Array([9, 8, 7]));
    const crossTrack = createTrackingBackend();
    const hostCross = createCoLocatedRustEngineWorkerHost({
      backend: crossTrack.backend,
      blobs: staticBlobsA,
      wasmModule: trappingModule,
    });
    expect(
      (
        await dispatchEngineRequest(hostCross, {
          id: 1,
          method: "open",
          options: {
            ...TEST_OPEN_OPTIONS,
            dbName: "db-A",
            scopeKey: "scope-A",
          },
        })
      ).ok,
    ).toBe(true);
    // Explicit delete(B) while A is open MUST fail and leave A open with A's blobs untouched.
    expect(
      (
        await dispatchEngineRequest(hostCross, {
          id: 2,
          method: "delete",
          options: {
            ...TEST_OPEN_OPTIONS,
            dbName: "db-B",
            scopeKey: "scope-B",
          },
        })
      ).ok,
    ).toBe(false);
    expect(hostCross.state.status).toBe("open");
    expect(staticBlobsA.readBlob("k-a")).toEqual(new Uint8Array([9, 8, 7]));

    // After closing A, explicit delete(B) succeeds without clearing A's static blobs or pin.
    expect(
      (await dispatchEngineRequest(hostCross, { id: 3, method: "close" })).ok,
    ).toBe(true);
    expect(
      (
        await dispatchEngineRequest(hostCross, {
          id: 4,
          method: "delete",
          options: {
            ...TEST_OPEN_OPTIONS,
            dbName: "db-B",
            scopeKey: "scope-B",
          },
        })
      ).ok,
    ).toBe(true);
    expect(staticBlobsA.readBlob("k-a")).toEqual(new Uint8Array([9, 8, 7]));
    // Static pin remains on scope-A, so opening scope-B still fails, and lastOpenOptions still tracks A.
    expect(
      (
        await dispatchEngineRequest(hostCross, {
          id: 5,
          method: "open",
          options: {
            ...TEST_OPEN_OPTIONS,
            dbName: "db-B",
            scopeKey: "scope-B",
          },
        })
      ).ok,
    ).toBe(false);
    hostCross.dispose();

    // Opaque static blob store without deleteBlobs or clear() stays pinned after delete.
    const opaqueBlobs = {
      deleteBlob() {},
      readBlob: () => null,
      writeBlob() {},
    };
    const opaqueTrack = createTrackingBackend();
    const hostOpaque = createCoLocatedRustEngineWorkerHost({
      backend: opaqueTrack.backend,
      blobs: opaqueBlobs,
      wasmModule: trappingModule,
    });
    expect(
      (
        await dispatchEngineRequest(hostOpaque, {
          id: 1,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-opaque-A" },
        })
      ).ok,
    ).toBe(true);
    expect(
      (await dispatchEngineRequest(hostOpaque, { id: 2, method: "delete" })).ok,
    ).toBe(true);
    expect(
      (
        await dispatchEngineRequest(hostOpaque, {
          id: 3,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-opaque-B" },
        })
      ).ok,
    ).toBe(false);
    hostOpaque.dispose();

    // Persistent opens require blobs + deleteBlobs (or clearable static store) + runtimePeerSeed.
    const seedTrack = createTrackingBackend();
    const hostNoDelete = createCoLocatedRustEngineWorkerHost({
      backend: seedTrack.backend,
      blobs: opaqueBlobs,
      runtimePeerSeed: "seed-1",
      wasmModule: trappingModule,
    });
    expect(
      (
        await dispatchEngineRequest(hostNoDelete, {
          id: 1,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, persistence: "opfs-sahpool" },
        })
      ).ok,
    ).toBe(false);
    const hostNoSeed = createCoLocatedRustEngineWorkerHost({
      backend: seedTrack.backend,
      blobs: opaqueBlobs,
      deleteBlobs() {},
      wasmModule: trappingModule,
    });
    expect(
      (
        await dispatchEngineRequest(hostNoSeed, {
          id: 1,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, persistence: "opfs-sahpool" },
        })
      ).ok,
    ).toBe(false);
    expect(seedTrack.counts.opened).toBe(0);
    hostNoDelete.dispose();
    hostNoSeed.dispose();
  });

  test("WASM trap followed by failed reopen of same scope still allows bare delete to purge DB and blobs", async () => {
    let openAttempt = 0;
    const deletedScopes: string[] = [];
    const deletedCount = { value: 0 };
    const backend = {
      async open() {
        openAttempt += 1;
        if (openAttempt === 2) {
          throw new Error("transient reopen failure");
        }
        return createFakeDb();
      },
      async close() {},
      async delete() {
        deletedCount.value += 1;
      },
    };
    const trappedOpts: CoLocatedEngineOpenOptions = {
      ...TEST_OPEN_OPTIONS,
      dbName: "db-trapped-same",
      scopeKey: "scope-trapped-same",
    };
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs: () => createInMemoryEngineBlobStore(),
      deleteBlobs(scopeKey) {
        deletedScopes.push(scopeKey);
      },
      wasmModule: trappingModule,
    });
    expect(
      (
        await dispatchEngineRequest(host, {
          id: 1,
          method: "open",
          options: trappedOpts,
        })
      ).ok,
    ).toBe(true);
    // Trigger WASM trap -> transitions to failed(trappedOpts).
    expect(
      (await dispatchEngineRequest(host, { id: 2, method: "migrateSchema" }))
        .ok,
    ).toBe(false);
    expect(host.state.status).toBe("failed");

    // Failed reopen of the SAME trapped scope preserves trappedOpts in lastOpenOptions.
    expect(
      (
        await dispatchEngineRequest(host, {
          id: 3,
          method: "open",
          options: trappedOpts,
        })
      ).ok,
    ).toBe(false);
    expect(host.state.status).toBe("closed");

    // Plain delete still purges the trapped DB and its blobs.
    expect(
      (await dispatchEngineRequest(host, { id: 4, method: "delete" })).ok,
    ).toBe(true);
    expect(deletedCount.value).toBe(1);
    expect(deletedScopes).toEqual(["scope-trapped-same"]);
    host.dispose();
  });

  test("same-scope failed reopen from closed or open preserves bare delete target; wrong-length blobKey fails", async () => {
    let failNextOpen = false;
    const deletedScopes: string[] = [];
    const deletedCount = { value: 0 };
    const backend = {
      async open() {
        if (failNextOpen) {
          failNextOpen = false;
          throw new Error("same-scope reopen failed");
        }
        return createFakeDb();
      },
      async close() {},
      async delete() {
        deletedCount.value += 1;
      },
    };
    const sameOpts: CoLocatedEngineOpenOptions = {
      ...TEST_OPEN_OPTIONS,
      dbName: "db-same-scope",
      scopeKey: "scope-same-reopen",
    };
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs: () => createInMemoryEngineBlobStore(),
      deleteBlobs(scopeKey) {
        deletedScopes.push(scopeKey);
      },
      wasmModule: trappingModule,
    });
    // close(A) -> open(A) fails -> bare delete() purges A.
    expect(
      (
        await dispatchEngineRequest(host, {
          id: 1,
          method: "open",
          options: sameOpts,
        })
      ).ok,
    ).toBe(true);
    expect(
      (await dispatchEngineRequest(host, { id: 2, method: "close" })).ok,
    ).toBe(true);
    failNextOpen = true;
    expect(
      (
        await dispatchEngineRequest(host, {
          id: 3,
          method: "open",
          options: sameOpts,
        })
      ).ok,
    ).toBe(false);
    expect(
      (await dispatchEngineRequest(host, { id: 4, method: "delete" })).ok,
    ).toBe(true);
    expect(deletedCount.value).toBe(1);
    expect(deletedScopes).toEqual(["scope-same-reopen"]);

    // open(A) -> open(A) fails -> bare delete() purges A.
    expect(
      (
        await dispatchEngineRequest(host, {
          id: 5,
          method: "open",
          options: sameOpts,
        })
      ).ok,
    ).toBe(true);
    failNextOpen = true;
    expect(
      (
        await dispatchEngineRequest(host, {
          id: 6,
          method: "open",
          options: sameOpts,
        })
      ).ok,
    ).toBe(false);
    expect(
      (await dispatchEngineRequest(host, { id: 7, method: "delete" })).ok,
    ).toBe(true);
    expect(deletedCount.value).toBe(2);
    expect(deletedScopes).toEqual(["scope-same-reopen", "scope-same-reopen"]);
    host.dispose();

    // Explicit wrong-length blobKey is rejected on open.
    const badKeyHost = createCoLocatedRustEngineWorkerHost({
      backend: createTrackingBackend().backend,
      blobKey: new Uint8Array(16),
      wasmModule: trappingModule,
    });
    const badKeyRes = await dispatchEngineRequest(badKeyHost, {
      id: 1,
      method: "open",
      options: sameOpts,
    });
    expect(badKeyRes.ok).toBe(false);
    badKeyHost.dispose();
  });
});
