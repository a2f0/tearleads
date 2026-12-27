import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertBuiltWorkspaceDepsFresh,
  assertNativeCoreLibraryFresh,
  type BuiltArtifactCheckResult,
  checkBuiltWorkspaceDepFresh,
  checkNativeCoreLibraryFresh,
} from "./builtArtifactGuards";

const BASE_TIME_SEC = 1_700_000_000;
const tempDirs: string[] = [];

function expectGuardFailed(
  result: BuiltArtifactCheckResult,
  reason: "missing" | "stale",
  expectedSnippets: readonly string[] = [],
): void {
  expect(result.status).toBe("failed");
  if (result.status !== "failed") {
    return;
  }
  expect(result.reason).toBe(reason);
  for (const snippet of expectedSnippets) {
    expect(result.message).toContain(snippet);
  }
}

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTimedFile(
  root: string,
  relativePath: string,
  offsetSec: number,
  content = "// fixture\n",
): string {
  const fullPath = join(root, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
  const timestamp = BASE_TIME_SEC + offsetSec;
  utimesSync(fullPath, timestamp, timestamp);
  return fullPath;
}

function createCoreFixture(options: {
  readonly includeBinary?: boolean;
  readonly libraryOffsetSec?: number;
  readonly platform?: NodeJS.Platform;
}): { readonly coreDir: string; readonly libraryPath: string } {
  const coreDir = createTempDir("tearleads-native-guard-core-");
  writeTimedFile(coreDir, "Cargo.toml", 0, "[workspace]\n");
  writeTimedFile(coreDir, "Cargo.lock", 0, "# lock\n");
  writeTimedFile(coreDir, "native-abi.json", 0, '{"abiVersion":1}\n');
  writeTimedFile(coreDir, "crates/tearleads-engine/src/lib.rs", 0);
  writeTimedFile(coreDir, "proto/tearleads/engine.proto", 0);

  const platform = options.platform ?? "darwin";
  const fileName =
    platform === "darwin"
      ? "libtearleads_native.dylib"
      : platform === "win32"
        ? "tearleads_native.dll"
        : "libtearleads_native.so";
  const libraryPath = join(coreDir, "pkg", "native", fileName);
  if (options.includeBinary !== false) {
    writeTimedFile(
      coreDir,
      join("pkg", "native", fileName),
      options.libraryOffsetSec ?? 10,
      "native-binary",
    );
  }
  return { coreDir, libraryPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

describe("checkNativeCoreLibraryFresh", () => {
  test("passes when the native library is newer than or equal to all core sources", () => {
    const { coreDir } = createCoreFixture({ libraryOffsetSec: 10 });
    expect(
      checkNativeCoreLibraryFresh({ coreDir, env: {}, platform: "darwin" }),
    ).toEqual({ status: "fresh" });

    writeTimedFile(coreDir, "crates/tearleads-engine/src/lib.rs", 10);
    expect(
      checkNativeCoreLibraryFresh({ coreDir, env: {}, platform: "darwin" }),
    ).toEqual({ status: "fresh" });
  });

  test("fails when the native library is missing by default, and skips when allowMissing is true", () => {
    const { coreDir, libraryPath } = createCoreFixture({
      includeBinary: false,
      platform: "linux",
    });

    const requiredResult = checkNativeCoreLibraryFresh({
      coreDir,
      env: {},
      platform: "linux",
      suiteName: "app test suite",
    });
    expectGuardFailed(requiredResult, "missing", [
      libraryPath,
      "app test suite",
      "bun run --cwd packages/core build:native",
    ]);

    expect(
      checkNativeCoreLibraryFresh({
        allowMissing: true,
        coreDir,
        env: {},
        platform: "linux",
      }),
    ).toEqual({ reason: "native library absent", status: "skipped" });
  });

  test.each([
    ["crates/tearleads-engine/src/sync.rs"],
    ["crates/tearleads-sqlite/csrc/tearleads_sqlite_vfs.c"],
    ["Cargo.toml"],
    ["Cargo.lock"],
    ["native-abi.json"],
    ["proto/tearleads/engine.proto"],
  ])("fails as stale when %s is newer than the native library", (stalePath) => {
    const { coreDir, libraryPath } = createCoreFixture({
      libraryOffsetSec: 10,
      platform: "darwin",
    });
    writeTimedFile(coreDir, stalePath, 20);

    const result = checkNativeCoreLibraryFresh({
      coreDir,
      env: {},
      platform: "darwin",
      suiteName: "bob-and-alice test suite",
    });
    expectGuardFailed(result, "stale", [
      libraryPath,
      stalePath,
      "bob-and-alice test suite",
      "bun run --cwd packages/core build:native",
    ]);
  });

  test("still reports stale libraries when allowMissing is true", () => {
    const { coreDir } = createCoreFixture({ libraryOffsetSec: 10 });
    writeTimedFile(coreDir, "crates/tearleads-native/src/lib.rs", 25);

    expectGuardFailed(
      checkNativeCoreLibraryFresh({
        allowMissing: true,
        coreDir,
        env: {},
        platform: "darwin",
      }),
      "stale",
    );
  });

  test("ignores files under target/, .DS_Store, src/, scripts/, and pkg/", () => {
    const { coreDir } = createCoreFixture({ libraryOffsetSec: 10 });
    writeTimedFile(
      coreDir,
      "target/release-native/libtearleads_native.dylib",
      50,
    );
    writeTimedFile(
      coreDir,
      "crates/tearleads-engine/target/debug/out.rlib",
      50,
    );
    writeTimedFile(coreDir, "crates/.DS_Store", 50);
    writeTimedFile(coreDir, "crates/tearleads-cli/README.md", 50);
    writeTimedFile(coreDir, "crates/tearleads-cli/src/main.rs", 50);
    writeTimedFile(coreDir, "crates/tearleads-bench/src/main.rs", 50);
    writeTimedFile(coreDir, "crates/tearleads-fuzz/src/lib.rs", 50);
    writeTimedFile(coreDir, "crates/tearleads-fuzz/seeds/case.hex", 50);
    writeTimedFile(coreDir, "crates/tearleads-sim/src/lib.rs", 50);
    writeTimedFile(coreDir, "src/nativeLibrary.ts", 50);
    writeTimedFile(coreDir, "scripts/buildNative.sh", 50);
    writeTimedFile(coreDir, "pkg/inline.js", 50);

    expect(
      checkNativeCoreLibraryFresh({ coreDir, env: {}, platform: "darwin" }),
    ).toEqual({ status: "fresh" });

    // Workspace member Cargo.toml manifests still count as stale inputs.
    writeTimedFile(coreDir, "crates/tearleads-cli/Cargo.toml", 60);
    expectGuardFailed(
      checkNativeCoreLibraryFresh({ coreDir, env: {}, platform: "darwin" }),
      "stale",
      ["crates/tearleads-cli/Cargo.toml"],
    );
  });

  test("resolves platform-specific library names for macOS, Linux, and Windows", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      const { coreDir } = createCoreFixture({
        libraryOffsetSec: 10,
        platform,
      });
      expect(
        checkNativeCoreLibraryFresh({ coreDir, env: {}, platform }),
      ).toEqual({ status: "fresh" });
    }
  });

  test("handles CI prebuilt mode (TEARLEADS_CORE_USE_PREBUILT_WASM)", () => {
    const { coreDir } = createCoreFixture({ libraryOffsetSec: 10 });
    // Simulate CI: artifact zip extracted older mtime than downstream checkout.
    writeTimedFile(coreDir, "crates/tearleads-engine/src/lib.rs", 30);

    // Any non-empty value matches `[ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ]`
    // in buildNative.sh; only unset or empty runs the staleness check.
    for (const value of ["1", "0"]) {
      expect(
        checkNativeCoreLibraryFresh({
          coreDir,
          env: { TEARLEADS_CORE_USE_PREBUILT_WASM: value },
          platform: "darwin",
        }),
      ).toEqual({
        reason: "prebuilt core mode (TEARLEADS_CORE_USE_PREBUILT_WASM)",
        status: "skipped",
      });
    }

    expectGuardFailed(
      checkNativeCoreLibraryFresh({
        coreDir,
        env: { TEARLEADS_CORE_USE_PREBUILT_WASM: "" },
        platform: "darwin",
      }),
      "stale",
    );

    // Missing binaries still fail even under TEARLEADS_CORE_USE_PREBUILT_WASM=1.
    const missingFixture = createCoreFixture({
      includeBinary: false,
      platform: "linux",
    });
    expectGuardFailed(
      checkNativeCoreLibraryFresh({
        coreDir: missingFixture.coreDir,
        env: { TEARLEADS_CORE_USE_PREBUILT_WASM: "1" },
        platform: "linux",
      }),
      "missing",
    );
  });

  test("handles custom TEARLEADS_NATIVE_LIBRARY_PATH outside packages/core/pkg/native", () => {
    const { coreDir } = createCoreFixture({
      includeBinary: false,
      platform: "darwin",
    });
    writeTimedFile(coreDir, "crates/tearleads-engine/src/lib.rs", 40);

    const customDir = createTempDir("tearleads-custom-native-");
    const customLib = writeTimedFile(
      customDir,
      "libtearleads_native.dylib",
      10,
      "custom",
    );

    expect(
      checkNativeCoreLibraryFresh({
        coreDir,
        env: { TEARLEADS_NATIVE_LIBRARY_PATH: customLib },
        platform: "darwin",
      }),
    ).toEqual({ reason: "custom native library path", status: "skipped" });

    // Missing custom override (outside pkg/native or a custom filename inside
    // pkg/native) always fails fast, even when allowMissing: true, and points
    // at TEARLEADS_NATIVE_LIBRARY_PATH rather than build:native.
    for (const missingPath of [
      join(customDir, "nonexistent.dylib"),
      join(coreDir, "pkg", "native", "custom_native.dylib"),
    ]) {
      for (const allowMissing of [false, true]) {
        expectGuardFailed(
          checkNativeCoreLibraryFresh({
            allowMissing,
            coreDir,
            env: {
              TEARLEADS_NATIVE_LIBRARY_PATH: missingPath,
            },
            platform: "darwin",
          }),
          "missing",
          ["TEARLEADS_NATIVE_LIBRARY_PATH"],
        );
      }
    }
  });
});

describe("checkBuiltWorkspaceDepFresh", () => {
  test("passes when dist is fresh and fails when dist is missing or stale", () => {
    const depDir = createTempDir("tearleads-dep-guard-");
    writeTimedFile(depDir, "src/index.ts", 10);

    expectGuardFailed(
      checkBuiltWorkspaceDepFresh(
        { dir: depDir, name: "@tearleads/client-sdk" },
        "bob-and-alice test suite",
      ),
      "missing",
      ["bun run --filter='@tearleads/client-sdk' build"],
    );

    writeTimedFile(depDir, "dist/index.js", 20);
    writeTimedFile(depDir, "src/.DS_Store", 30);
    writeTimedFile(depDir, "src/README.md", 35);
    writeTimedFile(depDir, "src/index.test.ts", 35);
    writeTimedFile(depDir, "src/widget.test.tsx", 35);
    writeTimedFile(depDir, "src/helper.testFixtures.ts", 35);
    writeTimedFile(depDir, "src/helper.testUtils.ts", 35);
    expect(
      checkBuiltWorkspaceDepFresh(
        { dir: depDir, name: "@tearleads/client-sdk" },
        "bob-and-alice test suite",
      ),
    ).toEqual({ status: "fresh" });

    writeTimedFile(depDir, "src/client.ts", 40);
    expectGuardFailed(
      checkBuiltWorkspaceDepFresh(
        { dir: depDir, name: "@tearleads/client-sdk" },
        "bob-and-alice test suite",
      ),
      "stale",
      ["src/client.ts", "bun run --filter='@tearleads/client-sdk' build"],
    );
  });
});

describe("assert guards", () => {
  test("invoke onFailure with the diagnostic message when stale, and return cleanly when fresh", () => {
    const { coreDir } = createCoreFixture({ libraryOffsetSec: 10 });
    expect(() =>
      assertNativeCoreLibraryFresh({
        coreDir,
        env: {},
        onFailure: (message) => {
          throw new Error(message);
        },
        platform: "darwin",
      }),
    ).not.toThrow();

    writeTimedFile(coreDir, "crates/tearleads-engine/src/stale.rs", 25);
    expect(() =>
      assertNativeCoreLibraryFresh({
        coreDir,
        env: {},
        onFailure: (message) => {
          throw new Error(message);
        },
        platform: "darwin",
      }),
    ).toThrow("bun run --cwd packages/core build:native");

    const depDir = createTempDir("tearleads-assert-dep-");
    writeTimedFile(depDir, "src/index.ts", 20);
    writeTimedFile(depDir, "dist/index.js", 10);
    expect(() =>
      assertBuiltWorkspaceDepsFresh(
        [{ dir: depDir, name: "@tearleads/client-sdk" }],
        {
          onFailure: (message) => {
            throw new Error(message);
          },
        },
      ),
    ).toThrow("bun run --filter='@tearleads/client-sdk' build");
  });

  test("default failure handler exits with code 1 and prints rebuild guidance to stderr", () => {
    const { coreDir } = createCoreFixture({ libraryOffsetSec: 10 });
    writeTimedFile(coreDir, "crates/tearleads-engine/src/stale.rs", 25);

    const guardModulePath = fileURLToPath(
      new URL("./builtArtifactGuards.ts", import.meta.url),
    );
    const probe = `
      import { assertNativeCoreLibraryFresh } from ${JSON.stringify(guardModulePath)};
      assertNativeCoreLibraryFresh({
        coreDir: ${JSON.stringify(coreDir)},
        env: {},
        platform: "darwin",
        suiteName: "app test suite",
      });
    `;
    const result = Bun.spawnSync([process.execPath, "-e", probe], {
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(
      "bun run --cwd packages/core build:native",
    );
    expect(result.stderr.toString()).toContain(
      "crates/tearleads-engine/src/stale.rs",
    );
  });
});
