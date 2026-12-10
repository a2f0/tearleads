import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { nativeLibraryFileName } from "@tearleads/core/native";
import {
  readExpectedNativeAbiVersion,
  verifyNativeLibraryLoad,
} from "./verifyNativeLibraryLoad";

const hostNativeLib = resolve(
  import.meta.dirname,
  "../../core/pkg/native",
  nativeLibraryFileName(),
);

test("verifyNativeLibraryLoad loads the built host library and validates its exact ABI version", () => {
  expect(existsSync(hostNativeLib)).toBe(true);
  const expectedAbi = readExpectedNativeAbiVersion();
  expect(() =>
    verifyNativeLibraryLoad(hostNativeLib, expectedAbi),
  ).not.toThrow();
  expect(() => verifyNativeLibraryLoad(hostNativeLib, expectedAbi + 1)).toThrow(
    /does not match expected ABI/,
  );
});

test("verifyNativeLibraryLoad rejects a corrupt native library file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tearleads-verify-native-bad-"));
  try {
    const fakeLib = join(dir, nativeLibraryFileName());
    await Bun.write(fakeLib, "not a shared library");
    expect(() => verifyNativeLibraryLoad(fakeLib)).toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
