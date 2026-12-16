import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNativeLibraryAvailable } from "@tearleads/core/native";
import { deriveNativeSqliteKey } from "./nativeEngineKey";
import {
  type NativeEngineBackend,
  NativeEngineManager,
} from "./nativeEngineManager";

const hasNativeLibrary = isNativeLibraryAvailable();

const stubEngineHandle = () => ({
  callRawJson: () => "{}",
  callRawProto: () => new Uint8Array(),
  close() {},
});

describe("NativeEngineManager (stub backend)", () => {
  let rootDir = "";

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-native-engine-stub-"));
  });

  afterEach(async () => {
    await rm(rootDir, { force: true, recursive: true });
  });

  test("enforces memory handle cap and preserves existing handle on invalid open", async () => {
    let closedCount = 0;
    const backend: NativeEngineBackend = {
      openMemory: () => ({
        callRawJson: (req) => JSON.stringify({ ok: true, result: { req } }),
        callRawProto: (req) => new Uint8Array(req),
        close: () => {
          closedCount += 1;
        },
      }),
      openPersistent: () => {
        throw new Error("unexpected persistent open");
      },
    };
    const manager = new NativeEngineManager({
      backend,
      engineDir: join(rootDir, "native-engine"),
    });

    for (let i = 1; i <= 16; i += 1) {
      const res = await manager.handleRequest({
        connectionId: `mem-${i}`,
        method: "open",
        params: {
          cipher: "chacha20",
          dbName: `m-${i}`,
          key: "",
          persistence: "memory",
        },
      });
      expect(res).toEqual({ ok: true });
    }

    const overflow = await manager.handleRequest({
      connectionId: "mem-17",
      method: "open",
      params: {
        cipher: "chacha20",
        dbName: "m-17",
        key: "",
        persistence: "memory",
      },
    });
    expect(overflow.ok).toBe(false);
    expect(closedCount).toBe(0);

    // Invalid persistent open does not tear down mem-1's existing handle.
    const invalidOpen = await manager.handleRequest({
      connectionId: "mem-1",
      method: "open",
      params: {
        cipher: "aes",
        dbName: "bad",
        key: "bad",
        persistence: "opfs-sahpool",
      },
    });
    expect(invalidOpen.ok).toBe(false);
    expect(closedCount).toBe(0);

    const callRes = await manager.handleRequest({
      connectionId: "mem-1",
      method: "call",
      params: { requestJson: '{"method":"version","params":{}}' },
    });
    expect(callRes.ok).toBe(true);
    expect(
      await manager.handleProtoCall("mem-1", new Uint8Array([7, 8, 9])),
    ).toEqual({ ok: true, responseBytes: new Uint8Array([7, 8, 9]) });
    expect(
      await manager.handleProtoCall("missing", new Uint8Array([1])),
    ).toMatchObject({ ok: false, status: 400 });
    manager.closeAll();
  });

  test("serializes concurrent delete and reopen on the same dbName without interleaving", async () => {
    const events: string[] = [];
    const manager = new NativeEngineManager({
      backend: {
        openMemory: stubEngineHandle,
        openPersistent: (dbFile) => {
          events.push(`open:${dbFile}`);
          return {
            ...stubEngineHandle(),
            close: () => {
              events.push(`close:${dbFile}`);
            },
          };
        },
      },
      engineDir: join(rootDir, "native-engine-serial"),
    });
    const key = randomBytes(32).toString("base64");
    const blobKey = randomBytes(32).toString("base64");
    const openParams = {
      blobKeyBase64: blobKey,
      blobNamespace: "ns",
      cipher: "chacha20",
      dbName: "same-db",
      key,
      persistence: "opfs-sahpool",
    };

    expect(
      await manager.handleRequest({
        connectionId: "c1",
        method: "open",
        params: openParams,
      }),
    ).toEqual({ ok: true });

    const [delRes, reopenRes] = await Promise.all([
      manager.handleRequest({ connectionId: "c1", method: "delete" }),
      manager.handleRequest({
        connectionId: "c2",
        method: "open",
        params: openParams,
      }),
    ]);
    expect(delRes).toEqual({ ok: true });
    expect(reopenRes).toEqual({ ok: true });
    expect(events).toHaveLength(3);
    expect(events[1]?.startsWith("close:")).toBe(true);
    expect(events[2]?.startsWith("open:")).toBe(true);
    manager.closeAll();
  });

  test("counts queued persistent opens as active so sibling wipeStorage refuses the race", async () => {
    const manager = new NativeEngineManager({
      backend: {
        openMemory: stubEngineHandle,
        openPersistent: stubEngineHandle,
      },
      engineDir: join(rootDir, "native-engine-queued"),
    });
    const openPromise = manager.handleRequest({
      connectionId: "c-queued",
      method: "open",
      params: {
        blobKeyBase64: randomBytes(32).toString("base64"),
        blobNamespace: "ns",
        cipher: "chacha20",
        dbName: "queued-db",
        key: randomBytes(32).toString("base64"),
        persistence: "opfs-sahpool",
      },
    });
    // Synchronously right after queueing, before the microtask opens the handle:
    expect(manager.hasOpenPersistentConnection()).toBe(true);
    expect(await openPromise).toEqual({ ok: true });
    expect(manager.hasOpenPersistentConnection()).toBe(true);
    manager.closeAll();
    expect(manager.hasOpenPersistentConnection()).toBe(false);

    // Failed persistent open must never leak the pending-open count.
    const failingOpen = manager.handleRequest({
      connectionId: "c-bad",
      method: "open",
      params: {
        cipher: "chacha20",
        dbName: "queued-db",
        key: "not-a-valid-key",
        persistence: "opfs-sahpool",
      },
    });
    expect(manager.hasOpenPersistentConnection()).toBe(true);
    expect((await failingOpen).ok).toBe(false);
    expect(manager.hasOpenPersistentConnection()).toBe(false);

    // wipeStorage queued ahead of a persistent open executes first and succeeds,
    // followed by the persistent open in queue order.
    const [wipeFirst, openAfter] = await Promise.all([
      manager.handleRequest({ connectionId: "c-wipe", method: "wipeStorage" }),
      manager.handleRequest({
        connectionId: "c-after",
        method: "open",
        params: {
          blobKeyBase64: randomBytes(32).toString("base64"),
          blobNamespace: "ns",
          cipher: "chacha20",
          dbName: "after-wipe-db",
          key: randomBytes(32).toString("base64"),
          persistence: "opfs-sahpool",
        },
      }),
    ]);
    expect(wipeFirst).toEqual({ ok: true });
    expect(openAfter).toEqual({ ok: true });
    expect(manager.hasOpenPersistentConnection()).toBe(true);
    manager.closeAll();
  });

  test("deletes an unopened persistent database by params.dbName without disturbing another open database", async () => {
    const engineDir = join(rootDir, "native-engine-unopened-delete");
    const manager = new NativeEngineManager({
      backend: {
        openMemory: stubEngineHandle,
        openPersistent: stubEngineHandle,
      },
      engineDir,
    });
    const key = randomBytes(32).toString("base64");
    const blobKey = randomBytes(32).toString("base64");
    expect(
      await manager.handleRequest({
        connectionId: "c-active",
        method: "open",
        params: {
          blobKeyBase64: blobKey,
          blobNamespace: "ns-active",
          cipher: "chacha20",
          dbName: "active-identity",
          key,
          persistence: "opfs-sahpool",
        },
      }),
    ).toEqual({ ok: true });
    expect(
      await manager.handleRequest({
        connectionId: "c-inactive",
        method: "open",
        params: {
          blobKeyBase64: blobKey,
          blobNamespace: "ns-inactive",
          cipher: "chacha20",
          dbName: "inactive-identity",
          key,
          persistence: "opfs-sahpool",
        },
      }),
    ).toEqual({ ok: true });
    expect(
      await manager.handleRequest({
        connectionId: "c-inactive",
        method: "close",
      }),
    ).toEqual({ ok: true });

    const vaultFiles = (name: string) => {
      const hash = createHash("sha256").update(name, "utf8").digest("hex");
      return {
        blobDir: join(engineDir, `${hash}.blobs`),
        dbFile: join(engineDir, `${hash}.sqlite3`),
      };
    };
    const active = vaultFiles("active-identity");
    const inactive = vaultFiles("inactive-identity");
    for (const target of [active, inactive]) {
      await writeFile(target.dbFile, "db-bytes");
      await writeFile(join(target.blobDir, "blob.bin"), "blob-bytes");
    }
    expect(existsSync(inactive.dbFile)).toBe(true);
    expect(existsSync(inactive.blobDir)).toBe(true);

    // Delete inactive-identity from a fresh connection ID using params.dbName.
    expect(
      await manager.handleRequest({
        connectionId: "c-delete-unopened",
        method: "delete",
        params: { dbName: "inactive-identity" },
      }),
    ).toEqual({ ok: true });
    expect(existsSync(inactive.dbFile)).toBe(false);
    expect(existsSync(inactive.blobDir)).toBe(false);
    expect(existsSync(active.dbFile)).toBe(true);
    expect(existsSync(active.blobDir)).toBe(true);

    // Active connection stays open and callable; attempting an unopened delete
    // targeting the currently open database is refused cleanly.
    const activeDelete = await manager.handleRequest({
      connectionId: "c-delete-active",
      method: "delete",
      params: { dbName: "active-identity" },
    });
    expect(activeDelete.ok).toBe(false);
    expect(
      await manager.handleRequest({
        connectionId: "c-active",
        method: "call",
        params: { requestJson: '{"method":"version","params":{}}' },
      }),
    ).toMatchObject({ ok: true });

    // Invalid dbName is rejected cleanly.
    const badDelete = await manager.handleRequest({
      connectionId: "c-delete-bad",
      method: "delete",
      params: { dbName: "" },
    });
    expect(badDelete.ok).toBe(false);
    manager.closeAll();
  });
});

describe.if(hasNativeLibrary)(
  "NativeEngineManager (real native library)",
  () => {
    let rootDir = "";
    let engineDir = "";
    let manager: NativeEngineManager;
    let siblingWiped = false;

    beforeEach(async () => {
      rootDir = await mkdtemp(join(tmpdir(), "tearleads-native-engine-real-"));
      engineDir = join(rootDir, "native-engine");
      siblingWiped = false;
      manager = new NativeEngineManager({
        engineDir,
        onWipeSiblingStorage: async () => {
          siblingWiped = true;
        },
      });
    });

    afterEach(async () => {
      manager.closeAll();
      await rm(rootDir, { force: true, recursive: true });
    });

    test("opens persistent encrypted engine, persists docs and blobs across reload, rejects wrong key, and deletes cleanly", async () => {
      const dbKey = randomBytes(32).toString("base64");
      const wrongKey = randomBytes(32).toString("base64");
      const blobKey = randomBytes(32).toString("base64");

      expect(
        await manager.handleRequest({ connectionId: "c1", method: "ping" }),
      ).toEqual({ message: "pong", ok: true });

      const openParams = {
        blobKeyBase64: blobKey,
        blobNamespace: "desktop-scope",
        cipher: "chacha20",
        dbName: "vault-desktop",
        key: dbKey,
        persistence: "opfs-sahpool",
        runtimePeerSeed: "desktop-peer-1",
      };
      expect(
        await manager.handleRequest({
          connectionId: "c1",
          method: "open",
          params: openParams,
        }),
      ).toEqual({ ok: true });

      const call = async (
        connectionId: string,
        method: string,
        params: Record<string, unknown> = {},
      ) => {
        const res = await manager.handleRequest({
          connectionId,
          method: "call",
          params: { requestJson: JSON.stringify({ method, params }) },
        });
        if (!res.ok || !("responseJson" in res)) {
          throw new Error(
            `Engine call ${method} failed: ${JSON.stringify(res)}`,
          );
        }
        return JSON.parse(res.responseJson);
      };

      expect((await call("c1", "migrateSchema")).ok).toBe(true);
      expect(
        (
          await call("c1", "upsertContainer", {
            displayName: "Desktop Vault",
            id: "c-desktop",
            organizationId: "org-desktop",
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await call("c1", "writeBlob", {
            dataBase64: Buffer.from("encrypted-disk-blob").toString("base64"),
            storageKey: "slot/1",
          })
        ).ok,
      ).toBe(true);

      // Reload on a fresh connection ID evicts stale handle cleanly and sees data.
      expect(
        await manager.handleRequest({
          connectionId: "c2",
          method: "open",
          params: openParams,
        }),
      ).toEqual({ ok: true });
      const readBlobRes = await call("c2", "readBlob", {
        storageKey: "slot/1",
      });
      expect(readBlobRes.ok).toBe(true);
      expect(
        Buffer.from(readBlobRes.result.dataBase64, "base64").toString("utf8"),
      ).toBe("encrypted-disk-blob");

      // Closing then reopening with the wrong ChaCha20 key fails.
      expect(
        await manager.handleRequest({ connectionId: "c2", method: "close" }),
      ).toEqual({ ok: true });
      const badKeyRes = await manager.handleRequest({
        connectionId: "c3",
        method: "open",
        params: { ...openParams, key: wrongKey },
      });
      expect(badKeyRes.ok).toBe(false);

      // Deleting via c2 removes SQLite and blob directory.
      expect(
        await manager.handleRequest({ connectionId: "c2", method: "delete" }),
      ).toEqual({ ok: true });

      // Reopen, refuse wipe while persistent handle is open, succeed after close.
      expect(
        await manager.handleRequest({
          connectionId: "c4",
          method: "open",
          params: openParams,
        }),
      ).toEqual({ ok: true });
      const deniedWipe = await manager.handleRequest({
        connectionId: "c4",
        method: "wipeStorage",
      });
      expect(deniedWipe.ok).toBe(false);
      expect(siblingWiped).toBe(false);

      await manager.handleRequest({ connectionId: "c4", method: "close" });
      const okWipe = await manager.handleRequest({
        connectionId: "c4",
        method: "wipeStorage",
      });
      expect(okWipe).toEqual({ ok: true });
      expect(siblingWiped).toBe(true);
      expect(existsSync(engineDir)).toBe(false);
    });
  },
);

describe("deriveNativeSqliteKey", () => {
  test("accepts canonical 32-byte base64 and 64-character hex keys and rejects passphrases", () => {
    const raw = randomBytes(32);
    expect(deriveNativeSqliteKey(raw.toString("base64"))).toEqual(
      new Uint8Array(raw),
    );
    expect(deriveNativeSqliteKey(raw.toString("hex"))).toEqual(
      new Uint8Array(raw),
    );
    expect(() => deriveNativeSqliteKey("weak-passphrase")).toThrow(
      "32-byte base64 or 64-character hex key",
    );
    expect(() =>
      deriveNativeSqliteKey(` ${raw.toString("base64")} `),
    ).toThrow();
    expect(() => deriveNativeSqliteKey("a".repeat(63))).toThrow();
  });
});
