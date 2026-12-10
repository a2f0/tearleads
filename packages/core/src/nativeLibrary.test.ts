import { afterEach, describe, expect, test } from "bun:test";
import {
  isNativeLibraryAvailable,
  NATIVE_LIBRARY_PATH_ENV,
  nativeLibraryFileName,
  resolveNativeLibraryPath,
  setNativeLibraryPath,
} from "./nativeLibrary";

const originalEnvValue = process.env[NATIVE_LIBRARY_PATH_ENV];

afterEach(() => {
  try {
    setNativeLibraryPath(null);
  } catch {
    // Another test in the same Bun worker may have already loaded the native library.
  }
  if (originalEnvValue === undefined) {
    delete process.env[NATIVE_LIBRARY_PATH_ENV];
  } else {
    process.env[NATIVE_LIBRARY_PATH_ENV] = originalEnvValue;
  }
});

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

  test("prefers explicit override, then env var, then default pkg/native path", () => {
    const defaultPath = resolveNativeLibraryPath();
    expect(defaultPath.endsWith(`pkg/native/${nativeLibraryFileName()}`)).toBe(
      true,
    );

    process.env[NATIVE_LIBRARY_PATH_ENV] = "/tmp/env-libtearleads_native.dylib";
    expect(resolveNativeLibraryPath()).toBe(
      "/tmp/env-libtearleads_native.dylib",
    );

    // If another test already loaded the library in this Bun process, calling
    // setNativeLibraryPath with a different path intentionally refuses to swap it.
    let canOverride = true;
    try {
      setNativeLibraryPath("/tmp/explicit-libtearleads_native.dylib");
    } catch {
      canOverride = false;
    }

    if (canOverride) {
      expect(resolveNativeLibraryPath()).toBe(
        "/tmp/explicit-libtearleads_native.dylib",
      );
      expect(isNativeLibraryAvailable()).toBe(false);
      setNativeLibraryPath(null);
      expect(resolveNativeLibraryPath()).toBe(
        "/tmp/env-libtearleads_native.dylib",
      );
    } else {
      expect(isNativeLibraryAvailable()).toBe(true);
    }
  });
});
