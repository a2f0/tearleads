import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isNativeLibraryAvailable,
  type NativeSqliteDatabase,
} from "@tearleads/core/native";
import {
  deriveNativeSqliteKey,
  type NativeSqliteBackend,
  NativeSqliteManager,
} from "./nativeSqliteManager";

const hasNativeLibrary = isNativeLibraryAvailable();

describe("deriveNativeSqliteKey", () => {
  test("preserves canonical 32-byte base64 and 64-char hex keys and rejects non-canonical strings", () => {
    const raw = randomBytes(32);
    expect(deriveNativeSqliteKey(raw.toString("base64"))).toEqual(
      new Uint8Array(raw),
    );
    expect(deriveNativeSqliteKey(raw.toString("hex"))).toEqual(
      new Uint8Array(raw),
    );
    expect(() => deriveNativeSqliteKey("weak-passphrase")).toThrow(
      "32-byte base64 or 64-character hex",
    );
    expect(() => deriveNativeSqliteKey("")).toThrow(
      "32-byte base64 or 64-character hex",
    );
  });
});

describe("NativeSqliteManager (dylib-free injected backend)", () => {
  let rootDir = "";
  let openedPaths: string[] = [];
  let closedCount = 0;
  let blobsWiped = 0;
  let manager: NativeSqliteManager;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-electrobun-mock-sql-"));
    openedPaths = [];
    closedCount = 0;
    blobsWiped = 0;

    const makeMockDb = (): NativeSqliteDatabase => ({
      close() {
        closedCount += 1;
      },
      exec(options) {
        return {
          rows:
            options.rowMode === "array"
              ? [[options.sql]]
              : [{ sql: options.sql }],
        };
      },
    });
    const backend: NativeSqliteBackend = {
      openMemory: makeMockDb,
      openPersistent(databaseFile, key) {
        expect(key.byteLength).toBe(32);
        openedPaths.push(databaseFile);
        writeFileSync(databaseFile, "stub-db");
        return makeMockDb();
      },
    };
    manager = new NativeSqliteManager({
      backend,
      onWipeBlobs: async () => {
        blobsWiped += 1;
      },
      sqliteDir: join(rootDir, "native-sqlite"),
    });
  });

  afterEach(async () => {
    manager.closeAll();
    await rm(rootDir, { force: true, recursive: true });
  });

  test("handles all RPC methods, rejects non-chacha20/weak keys, and evicts stale handles", async () => {
    const validKey = randomBytes(32).toString("base64");

    expect(
      await manager.handleRequest({ connectionId: "c1", method: "ping" }),
    ).toEqual({ message: "pong", ok: true });
    expect(
      await manager.handleRequest({
        connectionId: "c1",
        method: "exec",
        params: { sql: "SELECT 1" },
      }),
    ).toEqual({ message: "Database has not been initialized.", ok: false });

    const badCipher = await manager.handleRequest({
      connectionId: "c1",
      method: "init",
      params: {
        cipher: "sqlcipher",
        dbName: "db-a",
        key: validKey,
        persistence: "opfs-sahpool",
      },
    });
    expect(badCipher.ok).toBe(false);

    const weakKey = await manager.handleRequest({
      connectionId: "c1",
      method: "init",
      params: {
        cipher: "chacha20",
        dbName: "db-a",
        key: "not-canonical",
        persistence: "opfs-sahpool",
      },
    });
    expect(weakKey.ok).toBe(false);

    expect(
      await manager.handleRequest({
        connectionId: "c1",
        method: "init",
        params: {
          cipher: "chacha20",
          dbName: "db-a",
          key: validKey,
          persistence: "opfs-sahpool",
        },
      }),
    ).toEqual({ ok: true });
    expect(
      await manager.handleRequest({
        connectionId: "c1",
        method: "exec",
        params: { rowMode: "array", sql: "SELECT 1" },
      }),
    ).toEqual({ ok: true, rows: [["SELECT 1"]] });

    // Reopen from a second connection closes the first and marks it evicted
    // so a later bfcache restore can reopen cleanly.
    expect(
      await manager.handleRequest({
        connectionId: "c2",
        method: "init",
        params: {
          cipher: "chacha20",
          dbName: "db-a",
          key: validKey,
          persistence: "opfs-sahpool",
        },
      }),
    ).toEqual({ ok: true });
    expect(closedCount).toBe(1);
    expect(
      await manager.handleRequest({
        connectionId: "c1",
        method: "exec",
        params: { sql: "SELECT 1" },
      }),
    ).toEqual({
      connectionLost: true,
      message: "Native SQLite connection was superseded by another page.",
      ok: false,
    });

    // wipeStorage refuses active persistent connection, while wipeAllStorage clears all.
    const refusedWipe = await manager.handleRequest({
      connectionId: "c2",
      method: "wipeStorage",
    });
    expect(refusedWipe.ok).toBe(false);

    await manager.wipeAllStorage();
    expect(closedCount).toBe(2);
    expect(blobsWiped).toBe(1);
    expect(existsSync(openedPaths[0] ?? "")).toBe(false);
  });

  test("deletes persistent database files even when close precedes delete on the same connection", async () => {
    const validKey = randomBytes(32).toString("base64");
    expect(
      await manager.handleRequest({
        connectionId: "close-then-delete",
        method: "init",
        params: {
          cipher: "chacha20",
          dbName: "db-close-delete",
          key: validKey,
          persistence: "opfs-sahpool",
        },
      }),
    ).toEqual({ ok: true });
    const filePath = openedPaths[0] ?? "";
    expect(existsSync(filePath)).toBe(true);

    expect(
      await manager.handleRequest({
        connectionId: "close-then-delete",
        method: "close",
      }),
    ).toEqual({ ok: true });
    expect(existsSync(filePath)).toBe(true);

    expect(
      await manager.handleRequest({
        connectionId: "close-then-delete",
        method: "delete",
      }),
    ).toEqual({ ok: true });
    expect(existsSync(filePath)).toBe(false);
  });
});

describe.if(hasNativeLibrary)(
  "NativeSqliteManager (native SQLite3MultipleCiphers)",
  () => {
    let rootDir = "";
    let manager: NativeSqliteManager;

    beforeEach(async () => {
      rootDir = await mkdtemp(join(tmpdir(), "tearleads-electrobun-sqlite-"));
      manager = new NativeSqliteManager({
        sqliteDir: join(rootDir, "native-sqlite"),
      });
    });

    afterEach(async () => {
      manager.closeAll();
      await rm(rootDir, { force: true, recursive: true });
    });

    test("persists encrypted rows across close/reopen and fails closed on wrong key", async () => {
      const key = randomBytes(32).toString("base64");
      const wrongKey = randomBytes(32).toString("base64");

      expect(
        await manager.handleRequest({
          connectionId: "conn-1",
          method: "init",
          params: {
            cipher: "chacha20",
            dbName: "identity-a.sqlite3",
            key,
            persistence: "opfs-sahpool",
          },
        }),
      ).toEqual({ ok: true });

      expect(
        await manager.handleRequest({
          connectionId: "conn-1",
          method: "exec",
          params: { sql: "CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT)" },
        }),
      ).toEqual({ ok: true, rows: [] });

      expect(
        await manager.handleRequest({
          connectionId: "conn-1",
          method: "exec",
          params: {
            bind: ["item-1", "hello-native"],
            sql: "INSERT INTO items (id, val) VALUES (?, ?)",
          },
        }),
      ).toEqual({ ok: true, rows: [] });

      expect(
        await manager.handleRequest({
          connectionId: "conn-1",
          method: "close",
        }),
      ).toEqual({ ok: true });

      const wrongKeyResult = await manager.handleRequest({
        connectionId: "conn-2",
        method: "init",
        params: {
          cipher: "chacha20",
          dbName: "identity-a.sqlite3",
          key: wrongKey,
          persistence: "opfs-sahpool",
        },
      });
      expect(wrongKeyResult.ok).toBe(false);
      if (!wrongKeyResult.ok) {
        expect(wrongKeyResult.message).toContain("SQLITE_NOTADB");
      }

      expect(
        await manager.handleRequest({
          connectionId: "conn-3",
          method: "init",
          params: {
            cipher: "chacha20",
            dbName: "identity-a.sqlite3",
            key,
            persistence: "opfs-sahpool",
          },
        }),
      ).toEqual({ ok: true });

      expect(
        await manager.handleRequest({
          connectionId: "conn-3",
          method: "exec",
          params: { rowMode: "object", sql: "SELECT id, val FROM items" },
        }),
      ).toEqual({ ok: true, rows: [{ id: "item-1", val: "hello-native" }] });

      expect(
        await manager.handleRequest({
          connectionId: "conn-3",
          method: "delete",
        }),
      ).toEqual({ ok: true });
      expect(await readdir(join(rootDir, "native-sqlite"))).toEqual([]);
    });
  },
);
