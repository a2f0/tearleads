import { describe, expect, test } from "bun:test";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "../coLocatedRustEngineWorker";
import type { CoLocatedEngineOpenOptions } from "../protocol";
import {
  buildTrappingEngineWasm,
  createFakeDb,
  createPurgeTrackingHost,
  createTrackingBackend,
  engineAccepts,
} from "./coLocatedRustEngine.testUtils";

const TEST_OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-engine-delete-policy-test",
  key: "a".repeat(64),
  persistence: "memory",
  scopeKey: "scope-rust-delete",
};

const A_OPTIONS = { ...TEST_OPEN_OPTIONS, dbName: "db-A", scopeKey: "scope-A" };
const B_OPTIONS = { ...TEST_OPEN_OPTIONS, dbName: "db-B", scopeKey: "scope-B" };

const trappingModule = buildTrappingEngineWasm();

/** A purge tracking host whose next database open can be made to fail. */
function createReopenHost() {
  let failing = false;
  return {
    ...createPurgeTrackingHost(
      {
        blobs: () => createInMemoryEngineBlobStore(),
        wasmModule: trappingModule,
      },
      {
        onOpen: async () => {
          if (!failing) return;
          failing = false;
          throw new Error("transient reopen failure");
        },
      },
    ),
    failNextOpen() {
      failing = true;
    },
  };
}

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
      await engineAccepts(host, { method: "open", options: A_OPTIONS }),
    ).toBe(true);
    expect(
      await engineAccepts(host, { method: "open", options: B_OPTIONS }),
    ).toBe(false);

    // Bare delete after failed open B MUST refuse rather than deleting A.
    expect(await engineAccepts(host, { method: "delete" })).toBe(false);
    expect(deletedNames).toEqual([]);
    expect(deletedBlobScopes).toEqual([]);

    // Explicit delete(B) deletes B only and leaves A completely untouched.
    expect(
      await engineAccepts(host, { method: "delete", options: B_OPTIONS }),
    ).toBe(true);
    expect(deletedNames).toEqual(["db-B"]);
    expect(deletedBlobScopes).toEqual(["scope-B"]);
    host.dispose();
  });

  test("cross-scope delete(B) never wipes static store pinned to A; opaque stores stay pinned; persistent opens enforce policy", async () => {
    const staticBlobsA = createInMemoryEngineBlobStore();
    staticBlobsA.writeBlob("k-a", new Uint8Array([9, 8, 7]));
    const hostCross = createCoLocatedRustEngineWorkerHost({
      backend: createTrackingBackend().backend,
      blobs: staticBlobsA,
      wasmModule: trappingModule,
    });
    expect(
      await engineAccepts(hostCross, { method: "open", options: A_OPTIONS }),
    ).toBe(true);
    // Explicit delete(B) while A is open MUST fail and leave A open with A's blobs untouched.
    expect(
      await engineAccepts(hostCross, { method: "delete", options: B_OPTIONS }),
    ).toBe(false);
    expect(hostCross.state.status).toBe("open");
    expect(staticBlobsA.readBlob("k-a")).toEqual(new Uint8Array([9, 8, 7]));

    // After closing A, explicit delete(B) succeeds without clearing A's static blobs or pin.
    expect(await engineAccepts(hostCross, { method: "close" })).toBe(true);
    expect(
      await engineAccepts(hostCross, { method: "delete", options: B_OPTIONS }),
    ).toBe(true);
    expect(staticBlobsA.readBlob("k-a")).toEqual(new Uint8Array([9, 8, 7]));
    // Static pin remains on scope-A, so opening scope-B still fails, and lastOpenOptions still tracks A.
    expect(
      await engineAccepts(hostCross, { method: "open", options: B_OPTIONS }),
    ).toBe(false);
    hostCross.dispose();

    // Opaque static blob store without deleteBlobs or clear() stays pinned after delete.
    const opaqueBlobs = {
      deleteBlob() {},
      readBlob: () => null,
      writeBlob() {},
    };
    const hostOpaque = createCoLocatedRustEngineWorkerHost({
      backend: createTrackingBackend().backend,
      blobs: opaqueBlobs,
      wasmModule: trappingModule,
    });
    expect(
      await engineAccepts(hostOpaque, {
        method: "open",
        options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-opaque-A" },
      }),
    ).toBe(true);
    expect(await engineAccepts(hostOpaque, { method: "delete" })).toBe(true);
    expect(
      await engineAccepts(hostOpaque, {
        method: "open",
        options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-opaque-B" },
      }),
    ).toBe(false);
    hostOpaque.dispose();

    // Persistent opens require blobs + deleteBlobs (or clearable static store) + runtimePeerSeed.
    const seedTrack = createTrackingBackend();
    for (const incomplete of [
      { runtimePeerSeed: "seed-1" },
      { deleteBlobs() {} },
    ]) {
      const host = createCoLocatedRustEngineWorkerHost({
        backend: seedTrack.backend,
        blobs: opaqueBlobs,
        ...incomplete,
        wasmModule: trappingModule,
      });
      expect(
        await engineAccepts(host, {
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, persistence: "opfs-sahpool" },
        }),
      ).toBe(false);
      host.dispose();
    }
    expect(seedTrack.counts.opened).toBe(0);
  });

  test("WASM trap followed by failed reopen of same scope still allows bare delete to purge DB and blobs", async () => {
    const { counts, deletedScopes, failNextOpen, host } = createReopenHost();
    expect(
      await engineAccepts(host, { method: "open", options: A_OPTIONS }),
    ).toBe(true);
    // Trigger WASM trap -> transitions to failed(A_OPTIONS).
    expect(await engineAccepts(host, { method: "migrateSchema" })).toBe(false);
    expect(host.state.status).toBe("failed");

    // Failed reopen of the SAME trapped scope preserves A_OPTIONS in lastOpenOptions.
    failNextOpen();
    expect(
      await engineAccepts(host, { method: "open", options: A_OPTIONS }),
    ).toBe(false);
    expect(host.state.status).toBe("closed");

    // Plain delete still purges the trapped DB and its blobs.
    expect(await engineAccepts(host, { method: "delete" })).toBe(true);
    expect(counts.deleted).toBe(1);
    expect(deletedScopes).toEqual(["scope-A"]);
    host.dispose();
  });

  test("same-scope failed reopen from closed or open preserves bare delete target; wrong-length blobKey fails", async () => {
    const { counts, deletedScopes, failNextOpen, host } = createReopenHost();
    // [close(A) ->] open(A) fails -> bare delete() purges A.
    for (const [purges, closesFirst] of [
      [1, true],
      [2, false],
    ] as const) {
      expect(
        await engineAccepts(host, { method: "open", options: A_OPTIONS }),
      ).toBe(true);
      if (closesFirst) {
        expect(await engineAccepts(host, { method: "close" })).toBe(true);
      }
      failNextOpen();
      expect(
        await engineAccepts(host, { method: "open", options: A_OPTIONS }),
      ).toBe(false);
      expect(await engineAccepts(host, { method: "delete" })).toBe(true);
      expect(counts.deleted).toBe(purges);
      expect(deletedScopes).toEqual(Array(purges).fill("scope-A"));
    }
    host.dispose();

    // Explicit wrong-length blobKey is rejected on open.
    const badKeyHost = createCoLocatedRustEngineWorkerHost({
      backend: createTrackingBackend().backend,
      blobKey: new Uint8Array(16),
      wasmModule: trappingModule,
    });
    expect(
      await engineAccepts(badKeyHost, { method: "open", options: A_OPTIONS }),
    ).toBe(false);
    badKeyHost.dispose();
  });
});
