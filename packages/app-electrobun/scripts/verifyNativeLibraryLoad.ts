import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const nativeAbiPath = resolve(
  import.meta.dirname,
  "../../core/native-abi.json",
);

export function readExpectedNativeAbiVersion(): number {
  const parsed = JSON.parse(readFileSync(nativeAbiPath, "utf8")) as {
    readonly abiVersion?: unknown;
  };
  assert.ok(
    typeof parsed.abiVersion === "number" &&
      Number.isInteger(parsed.abiVersion) &&
      parsed.abiVersion > 0,
    `Invalid abiVersion in ${nativeAbiPath}`,
  );
  return parsed.abiVersion;
}

/**
 * Loads a compiled `libtearleads_native` library in a short-lived Bun child
 * process and verifies that its exported `tearleads_native_abi_version()`
 * matches `packages/core/native-abi.json`. Using a child process guarantees
 * Windows releases the DLL file handle before the caller cleans up temporary
 * extraction directories.
 */
export function verifyNativeLibraryLoad(
  libraryPath: string,
  expectedAbiVersion = readExpectedNativeAbiVersion(),
): void {
  const abiOutput = execFileSync(
    process.execPath,
    [
      "-e",
      'import { dlopen, FFIType } from "bun:ffi"; const lib = dlopen(process.env.TEARLEADS_VERIFY_NATIVE_LIB!, { tearleads_native_abi_version: { args: [], returns: FFIType.u32 } }); const v = lib.symbols.tearleads_native_abi_version(); lib.close(); console.log(String(v));',
    ],
    {
      encoding: "utf8",
      env: { ...process.env, TEARLEADS_VERIFY_NATIVE_LIB: libraryPath },
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
  assert.match(abiOutput, /^[1-9]\d*$/u, "Unexpected tearleads_native ABI");
  assert.equal(
    Number(abiOutput),
    expectedAbiVersion,
    `Native library ABI ${abiOutput} does not match expected ABI ${String(expectedAbiVersion)}`,
  );
}
