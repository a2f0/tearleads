import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type NativeKeychainBackend,
  NativeKeychainError,
  type NativeSqliteDatabase,
} from "@tearleads/core/native";
import {
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_SQLITE_PATH,
  ELECTROBUN_NATIVE_STORAGE_WIPE_PATH,
} from "../nativeBridgeProtocol";
import {
  createElectrobunNativeHost,
  type ElectrobunNativeHostDeps,
} from "./nativeHost";

function makeMockDb(): NativeSqliteDatabase {
  return {
    close() {},
    exec() {
      return { rows: [] };
    },
  };
}

function createMemoryKeychain(): NativeKeychainBackend {
  const entries = new Map<string, string>();
  return {
    delete(service, account) {
      return entries.delete(`${service}\0${account}`);
    },
    get(service, account) {
      return entries.get(`${service}\0${account}`) ?? null;
    },
    set(service, account, secret) {
      entries.set(`${service}\0${account}`, secret);
    },
  };
}

function createDeps(
  overrides: Partial<ElectrobunNativeHostDeps> & {
    readonly existingPaths?: ReadonlySet<string>;
  } = {},
): ElectrobunNativeHostDeps {
  const existing = overrides.existingPaths ?? new Set<string>();
  return {
    existsSync: (path) => existing.has(String(path)),
    isNativeLibraryAvailable: () => true,
    keychainBackend: createMemoryKeychain(),
    nativeLibraryFileName: () => "libtearleads_native.dylib",
    openNativeMemoryDatabase: makeMockDb,
    platform: "darwin",
    resolveNativeLibraryPath: () => "/app/pkg/native/libtearleads_native.dylib",
    setNativeLibraryPath: () => {},
    ...overrides,
  };
}

const BASE_OPTIONS = {
  allowedHost: "127.0.0.1:3002",
  allowedOrigin: "http://127.0.0.1:3002",
  packageDir: undefined,
  userDataDir: "/tmp/tearleads-user-data",
};

describe("createElectrobunNativeHost boot policy", () => {
  test("enables native storage and builds origin-gated preload when required library loads", async () => {
    const host = createElectrobunNativeHost(
      { ...BASE_OPTIONS, requireNativeStorage: true },
      createDeps(),
    );
    expect(host.bridgeConfig.nativeStorage).toBe(true);
    expect(host.bridgeConfig.nativeKeystore).toBe(true);
    expect(host.preloadScript).toContain(host.bridgeConfig.token);
    expect(host.preloadScript).toContain("http://127.0.0.1:3002");
    await host.close();
  });

  test("fails closed when native storage is required and the library is missing or broken", () => {
    expect(() =>
      createElectrobunNativeHost(
        { ...BASE_OPTIONS, requireNativeStorage: true },
        createDeps({ isNativeLibraryAvailable: () => false }),
      ),
    ).toThrow("not found");

    expect(() =>
      createElectrobunNativeHost(
        { ...BASE_OPTIONS, requireNativeStorage: true },
        createDeps({
          openNativeMemoryDatabase: () => {
            throw new Error("dlopen failed");
          },
        }),
      ),
    ).toThrow("dlopen failed");
  });

  test("fails closed when native store data already exists on disk even if fallback was requested", () => {
    for (const dirName of ["native-sqlite", "native-engine"]) {
      const existing = new Set([join(BASE_OPTIONS.userDataDir, dirName)]);
      expect(() =>
        createElectrobunNativeHost(
          { ...BASE_OPTIONS, requireNativeStorage: false },
          createDeps({
            existingPaths: existing,
            isNativeLibraryAvailable: () => false,
          }),
        ),
      ).toThrow("not found");
    }
  });

  test("falls back cleanly when optional and library is absent or fails to load", async () => {
    const absentHost = createElectrobunNativeHost(
      { ...BASE_OPTIONS, requireNativeStorage: false },
      createDeps({ isNativeLibraryAvailable: () => false }),
    );
    expect(absentHost.bridgeConfig.nativeStorage).toBe(false);
    await absentHost.close();

    const brokenHost = createElectrobunNativeHost(
      { ...BASE_OPTIONS, requireNativeStorage: false },
      createDeps({
        openNativeMemoryDatabase: () => {
          throw new Error("incompatible arch");
        },
      }),
    );
    expect(brokenHost.bridgeConfig.nativeStorage).toBe(false);
    expect(brokenHost.bridgeConfig.nativeKeystore).toBe(false);
    await brokenHost.close();
  });

  test("pins Linux keystore mode across boots and re-probes only after storage wipe", async () => {
    const unavailableKeychain: NativeKeychainBackend = {
      delete: () => false,
      get: () => {
        throw new NativeKeychainError("unavailable", "No D-Bus Secret Service");
      },
      set: () => {},
    };
    const tempDir = await mkdtemp(join(tmpdir(), "tearleads-linux-mode-"));
    try {
      // Boot 1: headless Linux without Secret Service pins browser-indexeddb.
      const headlessHost = createElectrobunNativeHost(
        { ...BASE_OPTIONS, requireNativeStorage: true, userDataDir: tempDir },
        createDeps({ keychainBackend: unavailableKeychain, platform: "linux" }),
      );
      expect(headlessHost.bridgeConfig.nativeStorage).toBe(true);
      expect(headlessHost.bridgeConfig.nativeKeystore).toBe(false);
      await headlessHost.close();

      // Boot 2: even if Secret Service becomes available later, the pinned
      // browser-indexeddb mode is honored so existing IndexedDB keys remain
      // readable instead of silently switching stores.
      const laterAvailableHost = createElectrobunNativeHost(
        { ...BASE_OPTIONS, requireNativeStorage: true, userDataDir: tempDir },
        createDeps({
          keychainBackend: createMemoryKeychain(),
          platform: "linux",
        }),
      );
      expect(laterAvailableHost.bridgeConfig.nativeKeystore).toBe(false);

      // Device reset wipes the pinned mode marker so Boot 3 re-probes cleanly.
      const wipeRes = await laterAvailableHost.handleRequest(
        new Request(
          `http://127.0.0.1:3002${ELECTROBUN_NATIVE_STORAGE_WIPE_PATH}`,
          {
            headers: {
              host: "127.0.0.1:3002",
              origin: "http://127.0.0.1:3002",
              [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]:
                laterAvailableHost.bridgeConfig.token,
            },
            method: "POST",
          },
        ),
      );
      expect(wipeRes?.status).toBe(204);
      await laterAvailableHost.close();

      const freshAfterWipe = createElectrobunNativeHost(
        { ...BASE_OPTIONS, requireNativeStorage: true, userDataDir: tempDir },
        createDeps({
          keychainBackend: createMemoryKeychain(),
          platform: "linux",
        }),
      );
      expect(freshAfterWipe.bridgeConfig.nativeKeystore).toBe(true);
      await freshAfterWipe.close();
    } finally {
      await rm(tempDir, { force: true, recursive: true });
    }

    // Once a vault created OS-keychain keys, a subsequent unavailable daemon
    // stays fail-closed on nativeKeystore=true instead of switching stores.
    const existingDir = await mkdtemp(
      join(tmpdir(), "tearleads-linux-marker-"),
    );
    try {
      const markerPath = join(existingDir, "native-keystore-keys.json");
      await writeFile(markerPath, JSON.stringify({ keyIds: [], version: 1 }));
      const existingMarkerHost = createElectrobunNativeHost(
        {
          ...BASE_OPTIONS,
          requireNativeStorage: true,
          userDataDir: existingDir,
        },
        createDeps({
          existingPaths: new Set([markerPath]),
          keychainBackend: unavailableKeychain,
          platform: "linux",
        }),
      );
      expect(existingMarkerHost.bridgeConfig.nativeKeystore).toBe(true);
      await existingMarkerHost.close();
    } finally {
      await rm(existingDir, { force: true, recursive: true });
    }

    // A locked Linux keyring stays fail-closed on nativeKeystore=true.
    const lockedDir = await mkdtemp(join(tmpdir(), "tearleads-linux-locked-"));
    try {
      const lockedKeychain: NativeKeychainBackend = {
        delete: () => false,
        get: () => {
          throw new NativeKeychainError("locked", "Keyring is locked");
        },
        set: () => {},
      };
      const lockedHost = createElectrobunNativeHost(
        { ...BASE_OPTIONS, requireNativeStorage: true, userDataDir: lockedDir },
        createDeps({ keychainBackend: lockedKeychain, platform: "linux" }),
      );
      expect(lockedHost.bridgeConfig.nativeKeystore).toBe(true);
      await lockedHost.close();
    } finally {
      await rm(lockedDir, { force: true, recursive: true });
    }

    // A non-locked Linux keychain error (e.g. misconfigured Secret Service
    // returning "keychain" / "io") falls back and pins browser-indexeddb, and a
    // corrupt mode file recovers via re-probe instead of aborting startup.
    const brokenDaemonDir = await mkdtemp(
      join(tmpdir(), "tearleads-linux-broken-"),
    );
    try {
      await writeFile(
        join(brokenDaemonDir, "native-keystore-mode.json"),
        "{corrupt",
      );
      const brokenKeychain: NativeKeychainBackend = {
        delete: () => false,
        get: () => {
          throw new NativeKeychainError("keychain", "D-Bus policy denied");
        },
        set: () => {},
      };
      const brokenHost = createElectrobunNativeHost(
        {
          ...BASE_OPTIONS,
          requireNativeStorage: true,
          userDataDir: brokenDaemonDir,
        },
        createDeps({ keychainBackend: brokenKeychain, platform: "linux" }),
      );
      expect(brokenHost.bridgeConfig.nativeKeystore).toBe(false);
      await brokenHost.close();
    } finally {
      await rm(brokenDaemonDir, { force: true, recursive: true });
    }
  });

  test("resolves workspace native library via packageDir when packaged path is absent", async () => {
    const resolvedPaths: string[] = [];
    const expectedWorkspaceLib =
      "/repo/packages/core/pkg/native/libtearleads_native.dylib";
    const host = createElectrobunNativeHost(
      {
        ...BASE_OPTIONS,
        packageDir: "/repo/packages/app-electrobun",
        requireNativeStorage: true,
      },
      createDeps({
        existingPaths: new Set([expectedWorkspaceLib]),
        setNativeLibraryPath: (path) => {
          if (path) resolvedPaths.push(path);
        },
      }),
    );
    expect(resolvedPaths).toEqual([expectedWorkspaceLib]);
    expect(host.bridgeConfig.nativeStorage).toBe(true);
    await host.close();
  });

  test("engine, sqlite, and storage wipe RPCs complete without deadlocking across sibling managers", async () => {
    const tempUserData = await mkdtemp(
      join(tmpdir(), "tearleads-native-host-wipe-"),
    );
    const host = createElectrobunNativeHost(
      {
        ...BASE_OPTIONS,
        requireNativeStorage: true,
        userDataDir: tempUserData,
      },
      createDeps(),
    );
    const post = (path: string, body?: unknown) =>
      host.handleRequest(
        new Request(`http://127.0.0.1:3002${path}`, {
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          headers: {
            "content-type": "application/json",
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
            [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: host.bridgeConfig.token,
          },
          method: "POST",
        }),
      );
    const withTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error(`Deadlock in ${label}`)), 1000);
        }),
      ]);

    try {
      const engineWipeRes = await withTimeout(
        post(ELECTROBUN_NATIVE_ENGINE_PATH, {
          connectionId: "e1",
          method: "wipeStorage",
        }),
        "engine wipeStorage",
      );
      expect(engineWipeRes?.status).toBe(200);
      expect(await engineWipeRes?.json()).toEqual({ ok: true });

      const sqliteWipeRes = await withTimeout(
        post(ELECTROBUN_NATIVE_SQLITE_PATH, {
          connectionId: "s1",
          method: "wipeStorage",
        }),
        "sqlite wipeStorage",
      );
      expect(sqliteWipeRes?.status).toBe(200);
      expect(await sqliteWipeRes?.json()).toEqual({ ok: true });

      const storageWipeRes = await withTimeout(
        post(ELECTROBUN_NATIVE_STORAGE_WIPE_PATH),
        "storage wipe",
      );
      expect(storageWipeRes?.status).toBe(204);
    } finally {
      await host.close();
      await rm(tempUserData, { force: true, recursive: true });
    }
  });
});
