import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  NativeKeychainError,
  nativeKeychainDelete,
  nativeKeychainGet,
  nativeKeychainSet,
} from "../native";

describe("@tearleads/core/native OS keychain", () => {
  test("rejects empty service/account and NUL bytes before touching OS keychain", () => {
    const capture = (fn: () => unknown): NativeKeychainError => {
      try {
        fn();
      } catch (error) {
        expect(error).toBeInstanceOf(NativeKeychainError);
        if (error instanceof NativeKeychainError) {
          return error;
        }
      }
      throw new Error("Expected NativeKeychainError.");
    };

    expect(capture(() => nativeKeychainGet("", "acct")).kind).toBe("invalid");
    expect(capture(() => nativeKeychainGet("svc", "")).kind).toBe("invalid");
    expect(
      capture(() => nativeKeychainSet("svc\0bad", "acct", "val")).kind,
    ).toBe("invalid");
    expect(capture(() => nativeKeychainDelete("svc", "acct\0bad")).kind).toBe(
      "invalid",
    );
  });

  test("classifies locked, unavailable, empty-envelope errors and preserves round-trip semantics", async () => {
    const nativePath = fileURLToPath(new URL("../native.ts", import.meta.url));
    const nativeLibraryPath = fileURLToPath(
      new URL("../nativeLibrary.ts", import.meta.url),
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        import { toArrayBuffer } from "bun:ffi";
        const target = ${JSON.stringify(nativeLibraryPath)};
        Bun.plugin({
          name: "mock-native-keychain",
          setup(build) {
            build.onLoad({ filter: /nativeLibrary\\.ts$/ }, async (args) => {
              if (args.path !== target) return undefined;
              return {
                contents: \`
                  import { toArrayBuffer } from "bun:ffi";
                  const enc = new TextEncoder();
                  const dec = new TextDecoder();
                  const store = new Map();
                  let nextHandle = 1n;
                  const buffers = new Map();
                  let forcedError = null;
                  export function __setForcedError(err) { forcedError = err; }
                  function allocOut(bytes, outPtr, outLen) {
                    const handle = nextHandle++;
                    buffers.set(handle, bytes);
                    const ptrView = new BigUint64Array(toArrayBuffer(outPtr, 0, 8));
                    const lenView = new BigUint64Array(toArrayBuffer(outLen, 0, 8));
                    ptrView[0] = bytes.byteLength > 0 ? handle : 0n;
                    lenView[0] = BigInt(bytes.byteLength);
                  }
                  function readStr(p, len) {
                    if (p === null || len === 0n) return "";
                    return dec.decode(new Uint8Array(toArrayBuffer(p, 0, Number(len))));
                  }
                  export const NATIVE_LIBRARY_PATH_ENV = "TEARLEADS_NATIVE_LIBRARY_PATH";
                  export function nativeLibraryFileName() { return "libtearleads_native.dylib"; }
                  export function resolveNativeLibraryPath() { return "/mock/libtearleads_native.dylib"; }
                  export function setNativeLibraryPath() {}
                  export function isNativeLibraryAvailable() { return true; }
                  export function nativeSlicePtr(bytes) {
                    return bytes.byteLength === 0 ? null : Bun.FFI.ptr(bytes);
                  }
                  export function decodeNativeUtf8(bytes) {
                    return bytes.byteLength === 0 ? "" : dec.decode(bytes);
                  }
                  export function takeNativeOutputBytes(_lib, addr, len) {
                    if (addr === 0n || len === 0n) return new Uint8Array(0);
                    const bytes = buffers.get(addr) ?? new Uint8Array(0);
                    buffers.delete(addr);
                    return bytes.slice();
                  }
                  export function parseNativeErrorEnvelope(bytes, fallbackMessage, fallbackKind = "sqlite") {
                    if (bytes.byteLength === 0) {
                      return { kind: fallbackKind, message: fallbackMessage, sqliteMessage: undefined };
                    }
                    const parsed = JSON.parse(decodeNativeUtf8(bytes));
                    return { kind: parsed.kind ?? fallbackKind, message: parsed.message ?? fallbackMessage, sqliteMessage: undefined };
                  }
                  export function loadNativeLibrary() {
                    return {
                      symbols: {
                        tearleads_native_keychain_get: (sp, sl, ap, al, outFound, outPtr, outLen) => {
                          const foundView = new Uint8Array(toArrayBuffer(outFound, 0, 1));
                          foundView[0] = 0;
                          if (forcedError) {
                            allocOut(forcedError === "empty" ? new Uint8Array(0) : enc.encode(JSON.stringify(forcedError)), outPtr, outLen);
                            return 1;
                          }
                          const key = readStr(sp, sl) + "\\0" + readStr(ap, al);
                          if (!store.has(key)) {
                            allocOut(new Uint8Array(0), outPtr, outLen);
                            return 0;
                          }
                          foundView[0] = 1;
                          allocOut(enc.encode(store.get(key)), outPtr, outLen);
                          return 0;
                        },
                        tearleads_native_keychain_set: (sp, sl, ap, al, vp, vl, outPtr, outLen) => {
                          if (forcedError) {
                            allocOut(forcedError === "empty" ? new Uint8Array(0) : enc.encode(JSON.stringify(forcedError)), outPtr, outLen);
                            return 1;
                          }
                          const key = readStr(sp, sl) + "\\0" + readStr(ap, al);
                          store.set(key, readStr(vp, vl));
                          allocOut(new Uint8Array(0), outPtr, outLen);
                          return 0;
                        },
                        tearleads_native_keychain_delete: (sp, sl, ap, al, outDeleted, outPtr, outLen) => {
                          const delView = new Uint8Array(toArrayBuffer(outDeleted, 0, 1));
                          delView[0] = 0;
                          if (forcedError) {
                            allocOut(forcedError === "empty" ? new Uint8Array(0) : enc.encode(JSON.stringify(forcedError)), outPtr, outLen);
                            return 1;
                          }
                          const key = readStr(sp, sl) + "\\0" + readStr(ap, al);
                          delView[0] = store.delete(key) ? 1 : 0;
                          allocOut(new Uint8Array(0), outPtr, outLen);
                          return 0;
                        },
                        tearleads_native_free: () => {},
                      },
                    };
                  }
                \`,
                loader: "ts",
              };
            });
          },
        });
        const libMod = await import(target);
        const {
          createNativeKeychainBackend,
          NativeKeychainError,
        } = await import(${JSON.stringify(nativePath)});
        const backend = createNativeKeychainBackend();

        // Missing -> null / false
        if (backend.get("svc", "acct") !== null || backend.delete("svc", "acct") !== false) {
          console.error("expected absent entry");
          process.exit(1);
        }

        // Empty secret distinguishes "" (found=1) from null (found=0)
        backend.set("svc", "empty", "");
        if (backend.get("svc", "empty") !== "") {
          console.error("expected empty string secret");
          process.exit(2);
        }

        // Normal set / update / delete
        backend.set("svc", "acct", "seed phrase one");
        if (backend.get("svc", "acct") !== "seed phrase one") {
          console.error("read mismatch");
          process.exit(3);
        }
        backend.set("svc", "acct", "seed phrase two");
        if (backend.get("svc", "acct") !== "seed phrase two") {
          console.error("update mismatch");
          process.exit(4);
        }
        if (!backend.delete("svc", "acct") || backend.get("svc", "acct") !== null) {
          console.error("delete mismatch");
          process.exit(5);
        }

        // Error kind classification
        for (const [payload, expectedKind] of [
          [{ kind: "locked", message: "keyring locked" }, "locked"],
          [{ kind: "unavailable", message: "no dbus" }, "unavailable"],
          ["empty", "keychain"],
        ]) {
          libMod.__setForcedError(payload);
          let caught;
          try {
            backend.get("svc", "acct");
          } catch (error) {
            caught = error;
          }
          if (!(caught instanceof NativeKeychainError) || caught.kind !== expectedKind) {
            console.error("bad error classification:", expectedKind, caught);
            process.exit(6);
          }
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
});
