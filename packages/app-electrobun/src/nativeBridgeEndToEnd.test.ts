import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLazyEncryptedBlobStore } from "@tearleads/client-sdk";
import {
  isNativeLibraryAvailable,
  type NativeKeychainBackend,
} from "@tearleads/core/native";
import { NativeBlobManager } from "./nativeBlobManager";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import { ELECTROBUN_NATIVE_SQLITE_PATH } from "./nativeBridgeProtocol";
import { NativeKeychainManager } from "./nativeKeychainManager";
import { NativeSqliteManager } from "./nativeSqliteManager";
import { createElectrobunNativeBlobStore } from "./renderer/electrobunNativeBlobStore";
import { createElectrobunNativePasswordKeychain } from "./renderer/electrobunNativePasswordKeychain";
import { createElectrobunNativeSQLiteRuntime } from "./renderer/electrobunNativeSqliteRuntime";
import { createElectrobunNativeBridgeClient } from "./renderer/nativeBridgeClient";

const hasNativeLibrary = isNativeLibraryAvailable();
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

function createMemoryKeychain(): NativeKeychainBackend {
  const map = new Map<string, string>();
  return {
    delete: (s, a) => map.delete(`${s}\0${a}`),
    get: (s, a) => map.get(`${s}\0${a}`) ?? null,
    set: (s, a, v) => {
      map.set(`${s}\0${a}`, v);
    },
  };
}

describe.if(hasNativeLibrary)("Electrobun native bridge end-to-end", () => {
  let rootDir = "";
  let sqliteManager: NativeSqliteManager;
  let blobManager: NativeBlobManager;
  let handler: (req: Request) => Promise<Response | null>;
  let bridgeClient: ReturnType<typeof createElectrobunNativeBridgeClient>;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-electrobun-e2e-"));
    const token = createNativeBridgeToken();
    blobManager = new NativeBlobManager(join(rootDir, "native-blobs"));
    sqliteManager = new NativeSqliteManager({
      onWipeBlobs: () => blobManager.wipeAll(),
      sqliteDir: join(rootDir, "native-sqlite"),
    });
    const keychainManager = new NativeKeychainManager({
      backend: createMemoryKeychain(),
    });
    handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      blobManager,
      keychainManager,
      sqliteManager,
    });

    bridgeClient = createElectrobunNativeBridgeClient(
      token,
      async (path, init) => {
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:3002");
        headers.set("origin", "http://127.0.0.1:3002");
        const response = await handler(
          new Request(`http://127.0.0.1:3002${path}`, {
            ...init,
            headers,
          }),
        );
        if (!response) {
          throw new Error(`Unhandled native bridge path: ${path}`);
        }
        return response;
      },
    );
  });

  afterEach(async () => {
    sqliteManager.closeAll();
    await blobManager.closeAll();
    await rm(rootDir, { force: true, recursive: true });
  });

  test("drives native SQLite runtime, encrypted disk blobs, and OS keychain over the authenticated bridge", async () => {
    const runtime = createElectrobunNativeSQLiteRuntime(bridgeClient);
    const dbKey = randomBytes(32).toString("base64");

    expect(await runtime.client.ping()).toEqual({ message: "pong", ok: true });
    await runtime.client.init({
      cipher: "chacha20",
      dbName: "desktop-user",
      key: dbKey,
      persistence: "opfs-sahpool",
    });
    await runtime.client.exec({
      sql: "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT)",
    });
    await runtime.client.exec({
      bind: ["n1", "stored in native SQLite3MultipleCiphers"],
      sql: "INSERT INTO notes (id, body) VALUES (?, ?)",
    });

    // Identity switch renewal creates a distinct client + id without workers.
    const previousId = runtime.id;
    runtime.renewClient?.();
    expect(runtime.id).not.toBe(previousId);

    await runtime.client.init({
      cipher: "chacha20",
      dbName: "desktop-user",
      key: dbKey,
      persistence: "opfs-sahpool",
    });
    const rows = await runtime.client.exec({
      rowMode: "object",
      sql: "SELECT id, body FROM notes",
    });
    expect(rows.rows).toEqual([
      { body: "stored in native SQLite3MultipleCiphers", id: "n1" },
    ]);

    // Encrypted disk blobs via createLazyEncryptedBlobStore + native backing store.
    const blobKey = crypto.getRandomValues(new Uint8Array(32));
    const encryptedStore = createLazyEncryptedBlobStore(
      "desktop-identity",
      async () => blobKey,
      (namespace) => createElectrobunNativeBlobStore(bridgeClient, namespace),
    );
    await encryptedStore.writeBytes(
      "doc/slot-1",
      ENCODER.encode("top-secret desktop attachment"),
    );

    // Verify ciphertext only on disk.
    const nsDirs = await readdir(join(rootDir, "native-blobs"));
    const blobFiles = await readdir(
      join(rootDir, "native-blobs", nsDirs[0] ?? ""),
    );
    const onDisk = await readFile(
      join(rootDir, "native-blobs", nsDirs[0] ?? "", blobFiles[0] ?? ""),
    );
    expect(DECODER.decode(onDisk)).not.toContain(
      "top-secret desktop attachment",
    );
    expect(await encryptedStore.readBytes("doc/slot-1")).toEqual(
      ENCODER.encode("top-secret desktop attachment"),
    );

    // Streaming write (> 4 MiB) + ranged read roundtrip.
    const largeBytes = new Uint8Array(4 * 1024 * 1024 + 512);
    for (let i = 0; i < largeBytes.byteLength; i += 1) {
      largeBytes[i] = i % 251;
    }
    const rawStore = createElectrobunNativeBlobStore(bridgeClient, "stream-ns");
    await rawStore.writeByteSource("big-slot", {
      byteLength: largeBytes.byteLength,
      async read(offset, byteLength) {
        return largeBytes.slice(offset, offset + byteLength);
      },
    });
    const opened = await rawStore.openByteSource("big-slot");
    expect(opened?.byteLength).toBe(largeBytes.byteLength);
    expect(await opened?.read(4 * 1024 * 1024, 512)).toEqual(
      largeBytes.slice(4 * 1024 * 1024),
    );

    // Native OS keychain save + pick.
    const keychain = createElectrobunNativePasswordKeychain(bridgeClient);
    expect(
      await keychain.save({
        account: "desktop-user",
        passphrase: "correct horse battery staple",
      }),
    ).toBe("saved");
    expect(await keychain.pick()).toBe("correct horse battery staple");

    await runtime.deleteData();
  });

  test("rejects unauthenticated requests at the bridge handler", async () => {
    const response = await handler(
      new Request(`http://127.0.0.1:3002${ELECTROBUN_NATIVE_SQLITE_PATH}`, {
        body: JSON.stringify({ connectionId: "evil", method: "ping" }),
        headers: {
          host: "127.0.0.1:3002",
          origin: "http://127.0.0.1:3002",
        },
        method: "POST",
      }),
    );
    expect(response?.status).toBe(403);
  });
});
