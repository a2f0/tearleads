import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
  localKeyringManifestScopeHash,
} from "@tearleads/client-sdk";
import { createTestLoopbackBridgeClient } from "./nativeBridge.testUtils";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import {
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_MANIFEST_PATHS,
  ELECTROBUN_NATIVE_STORAGE_WIPE_PATH,
} from "./nativeBridgeProtocol";
import {
  ELECTROBUN_MANIFEST_DIR_NAME,
  MAX_NATIVE_MANIFEST_BYTES,
  NativeManifestError,
  NativeManifestManager,
} from "./nativeManifestManager";
import { createElectrobunNativeLocalKeyringManifestStore } from "./renderer/electrobunNativeManifestStore";

const VALID_HASH_A = "a".repeat(64);
const VALID_HASH_B = "b".repeat(64);
const SAMPLE_JSON_A = JSON.stringify({ id: "a", version: 1 });
const SAMPLE_JSON_B = JSON.stringify({ id: "b", version: 1 });

describe("NativeManifestManager", () => {
  let rootDir = "";
  let manifestDir = "";
  let manager: NativeManifestManager;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-eb-manifest-"));
    manifestDir = join(rootDir, ELECTROBUN_MANIFEST_DIR_NAME);
    manager = new NativeManifestManager({ manifestDir });
  });

  afterEach(async () => {
    await rm(rootDir, { force: true, recursive: true });
  });

  test("round-trips load, atomic createIfAbsent, save, delete, and wipeAll", async () => {
    expect(await manager.load(VALID_HASH_A)).toBeNull();

    const [first, second] = await Promise.all([
      manager.createIfAbsent(VALID_HASH_A, SAMPLE_JSON_A),
      manager.createIfAbsent(VALID_HASH_A, SAMPLE_JSON_B),
    ]);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    expect(first.manifestJson).toBe(second.manifestJson);

    const winner = first.manifestJson;
    expect(await manager.load(VALID_HASH_A)).toBe(winner);

    if (process.platform !== "win32") {
      const dirStat = await stat(manifestDir);
      const fileStat = await stat(join(manifestDir, `${VALID_HASH_A}.json`));
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }

    await manager.save(VALID_HASH_A, SAMPLE_JSON_B);
    expect(await manager.load(VALID_HASH_A)).toBe(SAMPLE_JSON_B);

    await manager.save(VALID_HASH_B, SAMPLE_JSON_A);
    await manager.delete(VALID_HASH_A);
    expect(await manager.load(VALID_HASH_A)).toBeNull();
    expect(await manager.load(VALID_HASH_B)).toBe(SAMPLE_JSON_A);

    // Deleting an absent scope is idempotent.
    await manager.delete(VALID_HASH_A);

    await manager.wipeAll();
    expect(existsSync(manifestDir)).toBe(false);
    expect(await manager.load(VALID_HASH_B)).toBeNull();
  });

  test("rejects malformed scope hashes and invalid or oversized manifest payloads", async () => {
    for (const badHash of [
      "",
      "short",
      "A".repeat(64),
      `../${"a".repeat(61)}`,
      `${"a".repeat(63)}g`,
    ]) {
      await expect(manager.load(badHash)).rejects.toMatchObject({
        code: "invalid",
        status: 400,
      });
    }

    for (const badPayload of ["", "[]", '"string"', "123", "{not-json"]) {
      await expect(
        manager.save(VALID_HASH_A, badPayload),
      ).rejects.toBeInstanceOf(NativeManifestError);
    }

    const oversized = JSON.stringify({
      pad: "x".repeat(MAX_NATIVE_MANIFEST_BYTES),
    });
    await expect(manager.save(VALID_HASH_A, oversized)).rejects.toMatchObject({
      code: "invalid",
      status: 400,
    });
  });

  test("fails closed on corrupt stored UTF-8, corrupt JSON, and symlink attacks", async () => {
    await mkdir(manifestDir, { mode: 0o700, recursive: true });
    const manifestPath = join(manifestDir, `${VALID_HASH_A}.json`);

    await writeFile(manifestPath, Buffer.from([0xff, 0xfe, 0xfd]));
    await expect(manager.load(VALID_HASH_A)).rejects.toMatchObject({
      code: "io",
      status: 500,
    });

    await writeFile(manifestPath, "{corrupt");
    await expect(manager.load(VALID_HASH_A)).rejects.toMatchObject({
      code: "io",
      status: 500,
    });
    await rm(manifestPath);

    if (process.platform !== "win32") {
      const outsideFile = join(rootDir, "outside.json");
      await writeFile(outsideFile, SAMPLE_JSON_A);
      await symlink(outsideFile, manifestPath);

      await expect(manager.load(VALID_HASH_A)).rejects.toMatchObject({
        code: "io",
        status: 500,
      });
      await expect(
        manager.save(VALID_HASH_A, SAMPLE_JSON_B),
      ).rejects.toMatchObject({
        code: "io",
        status: 500,
      });
      await expect(manager.delete(VALID_HASH_A)).rejects.toMatchObject({
        code: "io",
        status: 500,
      });
      expect(await readFile(outsideFile, "utf8")).toBe(SAMPLE_JSON_A);

      // Symlinked keyring directory: refuse reads/writes and wipeAll unlinks
      // only the symlink without deleting the target directory.
      const outsideDir = join(rootDir, "outside-dir");
      await mkdir(outsideDir, { recursive: true });
      const sentinel = join(outsideDir, "keep.txt");
      await writeFile(sentinel, "safe");
      const linkedDir = join(rootDir, "linked-keyring");
      await symlink(outsideDir, linkedDir);
      const linkedManager = new NativeManifestManager({
        manifestDir: linkedDir,
      });
      await expect(linkedManager.load(VALID_HASH_A)).rejects.toMatchObject({
        code: "io",
        status: 500,
      });
      await expect(
        linkedManager.save(VALID_HASH_A, SAMPLE_JSON_A),
      ).rejects.toMatchObject({
        code: "io",
        status: 500,
      });
      await linkedManager.wipeAll();
      expect(existsSync(linkedDir)).toBe(false);
      expect(existsSync(sentinel)).toBe(true);
    }
  });
});

describe("Electrobun native manifest bridge & renderer store", () => {
  let rootDir = "";
  let manifestDir = "";

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-eb-manifest-bridge-"));
    manifestDir = join(rootDir, ELECTROBUN_MANIFEST_DIR_NAME);
  });

  afterEach(async () => {
    await rm(rootDir, { force: true, recursive: true });
  });

  test("enforces auth, HTTP method, payload limits, and integrates with LocalKeyring migration and wipe", async () => {
    const token = createNativeBridgeToken();
    const manifestManager = new NativeManifestManager({ manifestDir });
    const handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      engineManager: null,
      manifestManager,
    });

    const sendBridge = (
      path: string,
      opts: {
        readonly body?: unknown;
        readonly method?: string;
        readonly includeToken?: boolean;
      } = {},
    ) =>
      handler(
        new Request(`http://127.0.0.1:3002${path}`, {
          ...(opts.body !== undefined
            ? { body: JSON.stringify(opts.body) }
            : {}),
          headers: {
            ...(opts.body !== undefined
              ? { "content-type": "application/json" }
              : {}),
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
            ...(opts.includeToken !== false
              ? { [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token }
              : {}),
          },
          method: opts.method ?? "POST",
        }),
      );

    // Rejects GET and oversized payloads.
    const getRes = await sendBridge(ELECTROBUN_NATIVE_MANIFEST_PATHS.load, {
      method: "GET",
    });
    expect(getRes?.status).toBe(405);
    expect(getRes?.headers.get("cache-control")).toBe("no-store");

    const bigRes = await sendBridge(ELECTROBUN_NATIVE_MANIFEST_PATHS.save, {
      body: {
        manifestJson: "x".repeat(140 * 1024),
        scopeHash: VALID_HASH_A,
      },
    });
    expect(bigRes?.status).toBe(413);

    // Rejects unauthenticated requests to all four manifest routes.
    for (const path of Object.values(ELECTROBUN_NATIVE_MANIFEST_PATHS)) {
      const unauth = await sendBridge(path, {
        body: { scopeHash: VALID_HASH_A },
        includeToken: false,
      });
      expect(unauth?.status).toBe(403);
    }

    // End-to-end LocalKeyring migration from legacy WebView store onto native files.
    const bridge = createTestLoopbackBridgeClient(token, handler);

    const legacyStore = createMemoryLocalKeyringManifestStore();
    const keystore = createMemoryWrappingKeyKeystore();
    const scope = { accountId: "u-1", namespace: "tearleads.desktop" };
    const before = await createLocalKeyring({
      keystore,
      manifestStore: legacyStore,
    }).getOrCreateSession(scope);

    const nativeStore = createElectrobunNativeLocalKeyringManifestStore(
      bridge,
      {
        createLegacyManifestStore: () => legacyStore,
      },
    );
    const migrated = await createLocalKeyring({
      keystore,
      manifestStore: nativeStore,
    }).loadSession(scope);
    expect(migrated?.sqliteKey).toBe(before.sqliteKey);
    expect(migrated?.blobStoreKey).toEqual(before.blobStoreKey);
    expect(await legacyStore.loadManifest(scope)).toBeNull();

    const expectedFile = join(
      manifestDir,
      `${await localKeyringManifestScopeHash(scope)}.json`,
    );
    expect(existsSync(expectedFile)).toBe(true);

    // Storage wipe deletes native-keyring directory cleanly.
    const wipeRes = await handler(
      new Request(
        `http://127.0.0.1:3002${ELECTROBUN_NATIVE_STORAGE_WIPE_PATH}`,
        {
          headers: {
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
            [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
          },
          method: "POST",
        },
      ),
    );
    expect(wipeRes?.status).toBe(204);
    expect(existsSync(manifestDir)).toBe(false);

    before.dispose();
    migrated?.dispose();
    nativeStore.close?.();
  });

  test("returns 503 when native manifest manager is absent", async () => {
    const token = createNativeBridgeToken();
    const handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      engineManager: null,
      manifestManager: null,
    });
    const res = await handler(
      new Request(
        `http://127.0.0.1:3002${ELECTROBUN_NATIVE_MANIFEST_PATHS.load}`,
        {
          body: JSON.stringify({ scopeHash: VALID_HASH_A }),
          headers: {
            "content-type": "application/json",
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
            [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
          },
          method: "POST",
        },
      ),
    );
    expect(res?.status).toBe(503);
  });
});
