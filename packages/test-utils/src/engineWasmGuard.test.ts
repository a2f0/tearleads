import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkNativeCoreLibraryFresh } from "./builtArtifactGuards";
import { checkEngineWasmFresh, readEngineWasm } from "./engineWasmGuard";

const coreDirs: string[] = [];

afterEach(() => {
  for (const dir of coreDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

/** A core package whose files were written at the seconds given. */
function coreWith(files: Readonly<Record<string, number>>): string {
  const coreDir = mkdtempSync(join(tmpdir(), "tearleads-engine-guard-"));
  coreDirs.push(coreDir);
  for (const [path, second] of Object.entries(files)) {
    const file = join(coreDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "fixture");
    utimesSync(file, second, second);
  }
  return coreDir;
}

const WASM = "pkg/engine/tearleads_engine_wasm.wasm";
const LIBRARY = "pkg/native/libtearleads_native.dylib";
const SOURCE = "crates/tearleads-engine/src/lib.rs";

function check(coreDir: string, env = {}) {
  return checkEngineWasmFresh(join(coreDir, WASM), { coreDir, env });
}

test("an engine file that is older than the Rust source is refused", () => {
  // A new library does not help: `build:native` leaves the WASM as it was.
  const coreDir = coreWith({ [LIBRARY]: 30, [SOURCE]: 20, [WASM]: 10 });
  expect(check(coreDir)).toMatchObject({
    message: expect.stringContaining("packages/core build:engine-wasm"),
    reason: "stale",
    status: "failed",
  });
  expect(check(coreWith({ [SOURCE]: 20, [WASM]: 20 }))).toEqual({
    status: "fresh",
  });
});

test("a test gets the bytes of a current engine file only", () => {
  const read = (files: Readonly<Record<string, number>>) => {
    const coreDir = coreWith(files);
    const wasm = pathToFileURL(join(coreDir, WASM));
    return new TextDecoder().decode(readEngineWasm(wasm, { coreDir, env: {} }));
  };
  expect(read({ [SOURCE]: 10, [WASM]: 20 })).toBe("fixture");
  expect(() => read({ [SOURCE]: 20, [WASM]: 10 })).toThrow("is stale");
  expect(() => read({ [SOURCE]: 20 })).toThrow("is missing");
});

test("a missing engine file is refused, and a prebuilt one is not compared", () => {
  const env = { TEARLEADS_CORE_USE_PREBUILT_WASM: "1" };
  expect(check(coreWith({ [SOURCE]: 20 }), env)).toMatchObject({
    reason: "missing",
    status: "failed",
  });
  expect(check(coreWith({ [SOURCE]: 20, [WASM]: 10 }), env)).toEqual({
    reason: "prebuilt core mode (TEARLEADS_CORE_USE_PREBUILT_WASM)",
    status: "skipped",
  });
});

test("a newer Rust test makes neither the engine file nor the library outdated", () => {
  const coreDir = coreWith({
    "crates/tearleads-runtime/src/tests.rs": 20,
    "crates/tearleads-runtime/src/tests_remote_org.rs": 20,
    "crates/tearleads-engine/src/auth/tests/auth_register_tests.rs": 20,
    "crates/tearleads-engine/src/keyring/keyring_tests.rs": 20,
    "crates/tearleads-host/tests/live-api-parity/scenarios_doc.rs": 20,
    [LIBRARY]: 10,
    [SOURCE]: 10,
    [WASM]: 10,
  });
  expect(check(coreDir)).toEqual({ status: "fresh" });
  expect(
    checkNativeCoreLibraryFresh({ coreDir, env: {}, platform: "darwin" }),
  ).toEqual({ status: "fresh" });
});
