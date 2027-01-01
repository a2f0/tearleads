import { expect } from "bun:test";
import { fileURLToPath } from "node:url";

// What each mocked `nativeLibrary.ts` exports besides the calls under test.
const MOCK_LIBRARY_EXPORTS = `
  export const NATIVE_LIBRARY_PATH_ENV = "TEARLEADS_NATIVE_LIBRARY_PATH";
  export function nativeLibraryFileName() { return "libtearleads_native.dylib"; }
  export function resolveNativeLibraryPath() { return "/mock/libtearleads_native.dylib"; }
  export function setNativeLibraryPath() {}
  export function isNativeLibraryAvailable() { return true; }
  export function decodeNativeUtf8(bytes) {
    return bytes.byteLength === 0 ? "" : new TextDecoder().decode(bytes);
  }
  export function parseNativeErrorEnvelope(bytes, fallbackMessage, fallbackKind = "sqlite") {
    if (bytes.byteLength === 0) {
      return { kind: fallbackKind, message: fallbackMessage, sqliteMessage: undefined };
    }
    const parsed = JSON.parse(decodeNativeUtf8(bytes));
    return { kind: parsed.kind ?? fallbackKind, message: parsed.message ?? fallbackMessage, sqliteMessage: undefined };
  }
`;

/** Runs `script` in a new Bun process. It has to exit with 0 and print no error. */
export async function expectScriptToPass(script: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", script], {
    stderr: "pipe",
    stdout: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
}

/**
 * Runs `script` in a new Bun process where `nativeLibrary.ts` is replaced by
 * `librarySource`. The script finds it as `libMod`, and `native.ts` as `native`.
 */
export async function expectMockedNativeScriptToPass(
  librarySource: string,
  script: string,
): Promise<void> {
  const path = (relative: string) =>
    JSON.stringify(fileURLToPath(new URL(relative, import.meta.url)));
  await expectScriptToPass(`
    const target = ${path("../nativeLibrary.ts")};
    Bun.plugin({
      name: "mock-native-library",
      setup(build) {
        build.onLoad({ filter: /nativeLibrary\\.ts$/ }, async (args) =>
          args.path === target
            ? { contents: ${JSON.stringify(MOCK_LIBRARY_EXPORTS + librarySource)}, loader: "ts" }
            : undefined,
        );
      },
    });
    const libMod = await import(target);
    const native = await import(${path("../native.ts")});
    ${script}
  `);
}
