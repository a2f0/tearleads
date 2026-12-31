import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NATIVE_LIBRARY_PATH_ENV,
  nativeLibraryFileName,
} from "./nativeLibrary";

describe("nativeLibrary resolution", () => {
  test("returns the platform-specific native library file name", () => {
    const expected =
      process.platform === "darwin"
        ? "libtearleads_native.dylib"
        : process.platform === "win32"
          ? "tearleads_native.dll"
          : "libtearleads_native.so";
    expect(nativeLibraryFileName()).toBe(expected);
  });

  test("resolves explicit override, env var, and default path in an isolated process", async () => {
    const modulePath = fileURLToPath(
      new URL("./nativeLibrary.ts", import.meta.url),
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        const mod = await import(${JSON.stringify(modulePath)});
        delete process.env[mod.NATIVE_LIBRARY_PATH_ENV];
        const expectedSuffix = "pkg/native/" + mod.nativeLibraryFileName();
        const defaultPath = mod.resolveNativeLibraryPath();
        if (!defaultPath.endsWith(expectedSuffix)) {
          console.error("bad default path:", defaultPath);
          process.exit(1);
        }
        process.env[mod.NATIVE_LIBRARY_PATH_ENV] = "/tmp/nonexistent-env-tearleads.dylib";
        if (mod.resolveNativeLibraryPath() !== "/tmp/nonexistent-env-tearleads.dylib") {
          console.error("env override failed:", mod.resolveNativeLibraryPath());
          process.exit(2);
        }
        if (mod.isNativeLibraryAvailable() !== false) {
          console.error("expected unavailable for nonexistent env path");
          process.exit(3);
        }
        mod.setNativeLibraryPath("/tmp/nonexistent-explicit-tearleads.dylib");
        if (mod.resolveNativeLibraryPath() !== "/tmp/nonexistent-explicit-tearleads.dylib") {
          console.error("explicit override failed:", mod.resolveNativeLibraryPath());
          process.exit(4);
        }
        if (mod.isNativeLibraryAvailable() !== false) {
          console.error("expected unavailable for nonexistent explicit path");
          process.exit(5);
        }
        mod.setNativeLibraryPath(null);
        if (mod.resolveNativeLibraryPath() !== "/tmp/nonexistent-env-tearleads.dylib") {
          console.error("clearing override did not fall back to env:", mod.resolveNativeLibraryPath());
          process.exit(6);
        }
        `,
      ],
      { stderr: "pipe", stdout: "pipe" },
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
  });

  test("resolves ../pkg/native/<lib> when bundled to <app>/bun/index.js like packaged Electrobun", async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "core-native-bundle-")),
    );
    try {
      const entryPath = join(root, "entry.ts");
      const nativeEntryUrl = new URL("./native.ts", import.meta.url);
      writeFileSync(
        entryPath,
        `import { resolveNativeLibraryPath } from ${JSON.stringify(fileURLToPath(nativeEntryUrl))};\nconsole.log(resolveNativeLibraryPath());\n`,
        "utf8",
      );
      const outDir = join(root, "app", "bun");
      const build = await Bun.build({
        entrypoints: [entryPath],
        outdir: outDir,
        naming: "index.js",
        target: "bun",
      });
      expect(build.success).toBe(true);
      const env = { ...process.env };
      delete env[NATIVE_LIBRARY_PATH_ENV];
      const child = Bun.spawn([process.execPath, join(outDir, "index.js")], {
        env,
        stderr: "pipe",
        stdout: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe(
        join(root, "app", "pkg", "native", nativeLibraryFileName()),
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
