import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { NativeSqliteDatabase } from "@tearleads/core/native";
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

function createDeps(
  overrides: Partial<ElectrobunNativeHostDeps> & {
    readonly existingPaths?: ReadonlySet<string>;
  } = {},
): ElectrobunNativeHostDeps {
  const existing = overrides.existingPaths ?? new Set<string>();
  return {
    existsSync: (path) => existing.has(String(path)),
    isNativeLibraryAvailable: () => true,
    nativeLibraryFileName: () => "libtearleads_native.dylib",
    openNativeMemoryDatabase: makeMockDb,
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
    await brokenHost.close();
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
});
