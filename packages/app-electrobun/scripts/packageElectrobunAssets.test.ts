import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeLibraryFileName } from "@tearleads/core/native";
import { stageNativeLibrary } from "./packageElectrobunAssets";

const prebuiltWasmEnv = "TEARLEADS_CORE_USE_PREBUILT_WASM";
const originalPrebuiltWasm = process.env[prebuiltWasmEnv];

afterEach(() => {
  if (originalPrebuiltWasm === undefined) {
    delete process.env[prebuiltWasmEnv];
  } else {
    process.env[prebuiltWasmEnv] = originalPrebuiltWasm;
  }
});

test("stageNativeLibrary copies the platform native Rust library into app/pkg/native", async () => {
  const root = await mkdtemp(join(tmpdir(), "tearleads-stage-native-"));
  try {
    const libName = nativeLibraryFileName();
    const sourceDir = join(root, "packages/core/pkg/native");
    const appDir = join(root, "app");
    await mkdir(sourceDir, { recursive: true });
    await Bun.write(join(sourceDir, libName), "native-fixture");

    await stageNativeLibrary(appDir, root);

    expect(await readFile(join(appDir, "pkg/native", libName), "utf8")).toBe(
      "native-fixture",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stageNativeLibrary fails closed when the native library is absent even under TEARLEADS_CORE_USE_PREBUILT_WASM", async () => {
  const root = await mkdtemp(join(tmpdir(), "tearleads-stage-native-missing-"));
  try {
    process.env[prebuiltWasmEnv] = "1";
    const appDir = join(root, "app");
    await expect(stageNativeLibrary(appDir, root)).rejects.toThrow(
      /Missing native Rust library/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
