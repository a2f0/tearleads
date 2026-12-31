import { FFIType } from "bun:ffi";
import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import {
  EXPECTED_NATIVE_ABI_VERSION,
  NATIVE_SYMBOLS,
} from "../generatedNativeAbi";
import {
  createClientEngineServiceClient,
  createCoreServiceClient,
  createIdentityClient,
  createPqcClient,
} from "../index";
import {
  createNativeCoreTransport,
  installNativeCoreTransport,
  isNativeCoreTransportInstalled,
  NativeBulkCryptoError,
  nativeAes256GcmOpen,
  nativeAes256GcmSeal,
  nativeOpenBackupChunk,
  nativeSealBackupChunk,
  uninstallNativeCoreTransport,
} from "../native";

afterEach(() => {
  uninstallNativeCoreTransport();
});

describe("@tearleads/core/native RPC transport and bulk crypto", () => {
  test("generated native ABI bindings match native-abi.json", async () => {
    const abiToFfiType: Readonly<Record<string, FFIType>> = {
      const_u8_ptr: FFIType.ptr,
      i32: FFIType.i32,
      mut_u64_ptr: FFIType.ptr,
      mut_u8_ptr: FFIType.ptr,
      u32: FFIType.u32,
      u64: FFIType.u64,
      void: FFIType.void,
    };
    const mapAbiType = (abiType: string): FFIType => {
      const mapped = abiToFfiType[abiType];
      if (mapped === undefined) {
        throw new Error(`Unknown native ABI type in manifest: ${abiType}`);
      }
      return mapped;
    };
    const manifestPath = fileURLToPath(
      new URL("../../native-abi.json", import.meta.url),
    );
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      abiVersion: number;
      symbols: Array<{
        name: string;
        params: Array<{ name: string; type: string }>;
        returns: string;
      }>;
    };
    expect(EXPECTED_NATIVE_ABI_VERSION).toBe(manifest.abiVersion);
    expect(Object.keys(NATIVE_SYMBOLS)).toEqual(
      manifest.symbols.map((symbol) => symbol.name),
    );
    for (const symbol of manifest.symbols) {
      const generated = Reflect.get(NATIVE_SYMBOLS, symbol.name) as {
        args: readonly FFIType[];
        returns: FFIType;
      };
      expect(generated.args).toEqual(
        symbol.params.map((param) => mapAbiType(param.type)),
      );
      expect(generated.returns).toBe(mapAbiType(symbol.returns));
    }
  });

  test("native RPC transport matches WASM across core, PQC, identity, and client-engine services", () => {
    const nativeTransport = createNativeCoreTransport();
    expect(nativeTransport.coreVersion()).toBe(
      defaultCoreTransport.coreVersion(),
    );

    const nativeCore = createCoreServiceClient(nativeTransport);
    const wasmCore = createCoreServiceClient(defaultCoreTransport);
    expect(nativeCore.ping({ message: "hello" }).message).toBe(
      wasmCore.ping({ message: "hello" }).message,
    );

    const nativeEngine = createClientEngineServiceClient(nativeTransport);
    const wasmEngine = createClientEngineServiceClient(defaultCoreTransport);
    expect(nativeEngine.getEngineInfo({}).supportedPorts).toEqual(
      wasmEngine.getEngineInfo({}).supportedPorts,
    );

    const nativeId = createIdentityClient(nativeTransport);
    const wasmId = createIdentityClient(defaultCoreTransport);
    const phrase = `${"abandon ".repeat(23)}art`;
    const nativeKeys = nativeId.deriveIdentityKeyPairs({ seedPhrase: phrase });
    const wasmKeys = wasmId.deriveIdentityKeyPairs({ seedPhrase: phrase });
    expect(nativeKeys.keyPairs?.signingPublicKey.byteLength).toBeGreaterThan(0);
    expect(nativeKeys.keyPairs?.signingPublicKey).toEqual(
      wasmKeys.keyPairs?.signingPublicKey,
    );
    expect(nativeKeys.keyPairs?.encapsulationPublicKey).toEqual(
      wasmKeys.keyPairs?.encapsulationPublicKey,
    );

    const pqc = createPqcClient(nativeTransport);
    const pair = pqc.mlDsa87Keygen({
      seed: new Uint8Array(32).map((_, i) => i),
    });
    const message = new TextEncoder().encode("native mldsa87 check");
    const sig = pqc.mlDsa87Sign({
      message,
      secretKey: pair.secretKey,
    }).signature;
    expect(
      pqc.mlDsa87Verify({
        message,
        publicKey: pair.publicKey,
        signature: sig,
      }).valid,
    ).toBe(true);
  });

  test("installNativeCoreTransport bypasses WebAssembly.Module compilation", async () => {
    expect(isNativeCoreTransportInstalled()).toBe(false);
    installNativeCoreTransport();
    expect(isNativeCoreTransportInstalled()).toBe(true);
    expect(
      createCoreServiceClient(defaultCoreTransport).ping({
        message: "installed",
      }).message,
    ).toBe("installed");

    // Verify in a fresh Bun process that installing the native transport before
    // any RPC never invokes WebAssembly compilation/instantiation/validation,
    // and that once installed another caller cannot replace or clear it.
    const nativePath = fileURLToPath(new URL("../native.ts", import.meta.url));
    const indexPath = fileURLToPath(new URL("../index.ts", import.meta.url));
    const wasmPath = fileURLToPath(
      new URL("../../pkg/inline.js", import.meta.url),
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        let wasmCalls = 0;
        const trap = (name) => () => {
          wasmCalls += 1;
          throw new Error("unexpected WebAssembly." + name);
        };
        WebAssembly.Module = trap("Module");
        WebAssembly.compile = trap("compile");
        WebAssembly.instantiate = trap("instantiate");
        WebAssembly.compileStreaming = trap("compileStreaming");
        WebAssembly.instantiateStreaming = trap("instantiateStreaming");
        WebAssembly.validate = trap("validate");
        const { installNativeCoreTransport } = await import(${JSON.stringify(nativePath)});
        const { createCoreServiceClient } = await import(${JSON.stringify(indexPath)});
        const { defaultCoreTransport, setDefaultCoreTransportOverride } = await import(${JSON.stringify(wasmPath)});
        installNativeCoreTransport();
        const res = createCoreServiceClient(defaultCoreTransport).ping({ message: "no-wasm" });
        if (res.message !== "no-wasm" || wasmCalls !== 0) {
          console.error("unexpected:", res.message, wasmCalls);
          process.exit(1);
        }
        let replaced = false;
        try {
          setDefaultCoreTransportOverride({ dispatch: () => new Uint8Array(), coreVersion: () => "" });
          replaced = true;
        } catch {}
        let cleared = false;
        try {
          setDefaultCoreTransportOverride(undefined);
          cleared = true;
        } catch {}
        if (replaced || cleared) {
          console.error("override lock failed:", { replaced, cleared });
          process.exit(2);
        }
        `,
      ],
      { stderr: "pipe", stdout: "pipe" },
    );
    const [stderr, exitCode] = await Promise.all([
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
  });

  test("native AES-256-GCM interoperates byte-for-byte with WebCrypto and detects tampering", async () => {
    const key = new Uint8Array(32).fill(0x5a);
    const iv = new Uint8Array(12).fill(0x21);
    const aad = new TextEncoder().encode("aad-domain-header");
    const plaintext = new TextEncoder().encode(
      "native rust aes-256-gcm interop payload",
    );

    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      key,
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );

    // Native seal -> WebCrypto decrypt
    const nativeCiphertext = nativeAes256GcmSeal({ aad, iv, key, plaintext });
    const webOpened = new Uint8Array(
      await crypto.subtle.decrypt(
        { additionalData: aad, iv, name: "AES-GCM" },
        cryptoKey,
        nativeCiphertext,
      ),
    );
    expect(webOpened).toEqual(plaintext);

    // WebCrypto encrypt -> Native open
    const webCiphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { additionalData: aad, iv, name: "AES-GCM" },
        cryptoKey,
        plaintext,
      ),
    );
    expect(
      nativeAes256GcmOpen({ aad, ciphertext: webCiphertext, iv, key }),
    ).toEqual(plaintext);

    // Empty plaintext & empty AAD
    const emptyCt = nativeAes256GcmSeal({
      aad: new Uint8Array(0),
      iv,
      key,
      plaintext: new Uint8Array(0),
    });
    expect(emptyCt.byteLength).toBe(16);
    expect(
      nativeAes256GcmOpen({
        aad: new Uint8Array(0),
        ciphertext: emptyCt,
        iv,
        key,
      }).byteLength,
    ).toBe(0);

    // Tampered ciphertext rejected with kind="crypto"
    const tampered = nativeCiphertext.slice();
    tampered[tampered.byteLength - 1] =
      (tampered[tampered.byteLength - 1] ?? 0) ^ 0x01;
    let tamperError: unknown;
    try {
      nativeAes256GcmOpen({ aad, ciphertext: tampered, iv, key });
    } catch (error) {
      tamperError = error;
    }
    expect(tamperError).toBeInstanceOf(NativeBulkCryptoError);
    expect((tamperError as NativeBulkCryptoError).kind).toBe("crypto");
  });

  test("native backup chunk seal/open round-trips and rejects wrong chunk index or header", () => {
    const key = new Uint8Array(32).fill(0x33);
    const baseIv = new Uint8Array(12).fill(0x77);
    const fileHeaderBytes = new Uint8Array(56).fill(0x01);
    const chunkHeaderBytes = new Uint8Array(12).fill(0x02);
    const plaintext = new TextEncoder().encode("backup chunk payload bytes");

    const ciphertext = nativeSealBackupChunk({
      baseIv,
      chunkHeaderBytes,
      chunkIndex: 4,
      fileHeaderBytes,
      key,
      plaintext,
    });
    expect(
      nativeOpenBackupChunk({
        baseIv,
        chunkHeaderBytes,
        chunkIndex: 4,
        ciphertext,
        fileHeaderBytes,
        key,
      }),
    ).toEqual(plaintext);

    expect(() =>
      nativeOpenBackupChunk({
        baseIv,
        chunkHeaderBytes,
        chunkIndex: 5,
        ciphertext,
        fileHeaderBytes,
        key,
      }),
    ).toThrow(NativeBulkCryptoError);
  });

  test("native RPC errors surface as NativeCoreError with kind='rpc' and install fails closed when library load fails", async () => {
    const nativePath = fileURLToPath(new URL("../native.ts", import.meta.url));
    const nativeLibraryPath = fileURLToPath(
      new URL("../nativeLibrary.ts", import.meta.url),
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        const target = ${JSON.stringify(nativeLibraryPath)};
        Bun.plugin({
          name: "mock-native-library-errors",
          setup(build) {
            build.onLoad({ filter: /nativeLibrary\\.ts$/ }, async (args) => {
              if (args.path !== target) return undefined;
              return {
                contents: \`
                  const enc = new TextEncoder();
                  let mode = "empty";
                  export function __setDispatchMode(next) { mode = next; }
                  export const NATIVE_LIBRARY_PATH_ENV = "TEARLEADS_NATIVE_LIBRARY_PATH";
                  export function nativeLibraryFileName() { return "libtearleads_native.dylib"; }
                  export function resolveNativeLibraryPath() { return "/mock/libtearleads_native.dylib"; }
                  export function setNativeLibraryPath() {}
                  export function isNativeLibraryAvailable() { return true; }
                  export function nativeSlicePtr() { return null; }
                  export function decodeNativeUtf8(b) { return new TextDecoder().decode(b); }
                  export function takeNativeOutputBytes() {
                    if (mode === "invalid") {
                      return enc.encode(JSON.stringify({ kind: "invalid", message: "bad req" }));
                    }
                    return new Uint8Array(0);
                  }
                  export function parseNativeErrorEnvelope(bytes, fallbackMessage, fallbackKind = "sqlite") {
                    if (bytes.byteLength === 0) {
                      return { kind: fallbackKind, message: fallbackMessage, sqliteMessage: undefined };
                    }
                    const parsed = JSON.parse(decodeNativeUtf8(bytes));
                    return { kind: parsed.kind ?? fallbackKind, message: parsed.message ?? fallbackMessage, sqliteMessage: undefined };
                  }
                  export function loadNativeLibrary() {
                    if (mode === "abi-mismatch") {
                      throw new Error("Unsupported tearleads-native ABI version 999 (expected 2).");
                    }
                    return {
                      symbols: {
                        tearleads_native_core_version: () => 1,
                        tearleads_native_dispatch_rpc: () => 1,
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
          createNativeCoreTransport,
          installNativeCoreTransport,
          isNativeCoreTransportInstalled,
          NativeCoreError,
        } = await import(${JSON.stringify(nativePath)});

        // Empty error envelope from dispatch -> NativeCoreError with kind="rpc" (never "crypto" or "sqlite").
        const transport = createNativeCoreTransport();
        let dispatchErr;
        try {
          transport.dispatch(new Uint8Array([1, 2, 3]));
        } catch (error) {
          dispatchErr = error;
        }
        if (
          !(dispatchErr instanceof NativeCoreError) ||
          dispatchErr.kind !== "rpc" ||
          !dispatchErr.message.includes("RPC dispatch failed")
        ) {
          console.error("bad dispatch error:", dispatchErr);
          process.exit(1);
        }

        // Empty error envelope from coreVersion -> NativeCoreError with kind="rpc".
        let versionErr;
        try {
          transport.coreVersion();
        } catch (error) {
          versionErr = error;
        }
        if (
          !(versionErr instanceof NativeCoreError) ||
          versionErr.kind !== "rpc" ||
          !versionErr.message.includes("core version")
        ) {
          console.error("bad version error:", versionErr);
          process.exit(2);
        }

        // Structured error envelope -> NativeCoreError preserves kind="invalid".
        libMod.__setDispatchMode("invalid");
        let invalidErr;
        try {
          transport.dispatch(new Uint8Array([1, 2, 3]));
        } catch (error) {
          invalidErr = error;
        }
        if (
          !(invalidErr instanceof NativeCoreError) ||
          invalidErr.kind !== "invalid" ||
          invalidErr.message !== "bad req"
        ) {
          console.error("bad invalid error:", invalidErr);
          process.exit(4);
        }

        // Library ABI mismatch fails closed and leaves transport uninstalled.
        libMod.__setDispatchMode("abi-mismatch");
        let abiErr;
        try {
          installNativeCoreTransport();
        } catch (error) {
          abiErr = error;
        }
        if (
          !(abiErr instanceof Error) ||
          !abiErr.message.includes("ABI version 999") ||
          isNativeCoreTransportInstalled()
        ) {
          console.error("bad abi mismatch behavior:", abiErr, isNativeCoreTransportInstalled());
          process.exit(3);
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
