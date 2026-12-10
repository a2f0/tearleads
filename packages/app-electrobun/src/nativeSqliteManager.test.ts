import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isNativeLibraryAvailable } from "@tearleads/core/native";
import {
  deriveNativeSqliteKey,
  NativeSqliteManager,
} from "./nativeSqliteManager";

const hasNativeLibrary = isNativeLibraryAvailable();

describe("deriveNativeSqliteKey", () => {
  test("preserves canonical 32-byte base64 keyring keys directly", () => {
    const raw = randomBytes(32);
    const derived = deriveNativeSqliteKey(raw.toString("base64"));
    expect(derived).toEqual(new Uint8Array(raw));
  });

  test("preserves 64-char hex keys and deterministically hashes passphrases", () => {
    const raw = randomBytes(32);
    expect(deriveNativeSqliteKey(raw.toString("hex"))).toEqual(
      new Uint8Array(raw),
    );
    const first = deriveNativeSqliteKey("passphrase-key");
    const second = deriveNativeSqliteKey("passphrase-key");
    expect(first.byteLength).toBe(32);
    expect(first).toEqual(second);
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
        await manager.handleRequest({ connectionId: "conn-1", method: "ping" }),
      ).toEqual({ message: "pong", ok: true });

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
          params: {
            rowMode: "object",
            sql: "SELECT id, val FROM items",
          },
        }),
      ).toEqual({ ok: true, rows: [{ id: "item-1", val: "hello-native" }] });
    });

    test("releases stale handle on same-process reload or bfcache reopen", async () => {
      const key = randomBytes(32).toString("base64");
      expect(
        await manager.handleRequest({
          connectionId: "old-page",
          method: "init",
          params: {
            cipher: "chacha20",
            dbName: "reload-test",
            key,
            persistence: "opfs-sahpool",
          },
        }),
      ).toEqual({ ok: true });

      expect(
        await manager.handleRequest({
          connectionId: "new-page",
          method: "init",
          params: {
            cipher: "chacha20",
            dbName: "reload-test",
            key,
            persistence: "opfs-sahpool",
          },
        }),
      ).toEqual({ ok: true });

      const staleExec = await manager.handleRequest({
        connectionId: "old-page",
        method: "exec",
        params: { sql: "SELECT 1" },
      });
      expect(staleExec).toEqual({
        message: "Database has not been initialized.",
        ok: false,
      });

      const freshExec = await manager.handleRequest({
        connectionId: "new-page",
        method: "exec",
        params: { rowMode: "array", sql: "SELECT 42" },
      });
      expect(freshExec).toEqual({ ok: true, rows: [[42]] });
    });

    test("deletes database files and enforces wipeStorage guard + blob wipe callback", async () => {
      let blobsWiped = 0;
      const managerWithWipe = new NativeSqliteManager({
        onWipeBlobs: async () => {
          blobsWiped += 1;
        },
        sqliteDir: join(rootDir, "wipe-sqlite"),
      });
      const key = randomBytes(32).toString("base64");

      try {
        await managerWithWipe.handleRequest({
          connectionId: "conn-1",
          method: "init",
          params: {
            cipher: "chacha20",
            dbName: "to-delete",
            key,
            persistence: "opfs-sahpool",
          },
        });
        await managerWithWipe.handleRequest({
          connectionId: "conn-1",
          method: "exec",
          params: { sql: "CREATE TABLE t (x INTEGER)" },
        });

        const rejectedWipe = await managerWithWipe.handleRequest({
          connectionId: "conn-1",
          method: "wipeStorage",
        });
        expect(rejectedWipe.ok).toBe(false);

        expect(
          await managerWithWipe.handleRequest({
            connectionId: "conn-1",
            method: "delete",
          }),
        ).toEqual({ ok: true });
        const remaining = await readdir(join(rootDir, "wipe-sqlite"));
        expect(remaining).toEqual([]);

        expect(
          await managerWithWipe.handleRequest({
            connectionId: "conn-2",
            method: "wipeStorage",
          }),
        ).toEqual({ ok: true });
        expect(blobsWiped).toBe(1);
      } finally {
        managerWithWipe.closeAll();
      }
    });
  },
);
