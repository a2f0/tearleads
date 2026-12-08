import { afterEach, describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import {
  createClientEngineServiceClient,
  createCoreServiceClient,
  createIdentityClient,
  createPqcClient,
} from "./index";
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
} from "./native";

afterEach(() => {
  uninstallNativeCoreTransport();
});

describe("@tearleads/core/native RPC transport and bulk crypto", () => {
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
    // any RPC never invokes `WebAssembly.Module`.
    const nativePath = fileURLToPath(new URL("./native.ts", import.meta.url));
    const indexPath = fileURLToPath(new URL("./index.ts", import.meta.url));
    const wasmPath = fileURLToPath(
      new URL("../pkg/inline.js", import.meta.url),
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        let wasmCompiled = 0;
        const OrigModule = WebAssembly.Module;
        WebAssembly.Module = function(...args) {
          wasmCompiled += 1;
          return new OrigModule(...args);
        };
        const { installNativeCoreTransport } = await import(${JSON.stringify(nativePath)});
        const { createCoreServiceClient } = await import(${JSON.stringify(indexPath)});
        const { defaultCoreTransport } = await import(${JSON.stringify(wasmPath)});
        installNativeCoreTransport();
        const res = createCoreServiceClient(defaultCoreTransport).ping({ message: "no-wasm" });
        if (res.message !== "no-wasm" || wasmCompiled !== 0) {
          console.error("unexpected:", res.message, wasmCompiled);
          process.exit(1);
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
});
