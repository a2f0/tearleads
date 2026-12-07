import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadLocalWasmTransport } from "./bunLoader";
import { createPqcClient } from "./pqcClient";
import type { CoreWasmTransport } from "./transport";

describe("@tearleads/core RPC secret isolation and sync glue", () => {
  test("isolates keypair and encapsulation output ArrayBuffers and wipes wire buffers", async () => {
    const inner = await loadLocalWasmTransport();
    const capturedEnvelopes: Uint8Array[] = [];
    const capturedResponses: Uint8Array[] = [];
    const spyTransport: CoreWasmTransport = {
      coreVersion: () => inner.coreVersion(),
      dispatch(requestBytes) {
        capturedEnvelopes.push(requestBytes);
        const responseBytes = inner.dispatch(requestBytes);
        capturedResponses.push(responseBytes);
        return responseBytes;
      },
    };

    const pqc = createPqcClient(spyTransport);

    const dsa = pqc.mlDsa87Keygen({
      seed: new Uint8Array(32).map((_, index) => index + 1),
    });
    expect(dsa.publicKey.buffer).not.toBe(dsa.secretKey.buffer);
    expect(dsa.publicKey.buffer.byteLength).toBe(dsa.publicKey.byteLength);
    expect(dsa.secretKey.buffer.byteLength).toBe(dsa.secretKey.byteLength);

    const kem = pqc.mlKem1024Keygen({
      seed: new Uint8Array(64).map((_, index) => index + 1),
    });
    expect(kem.publicKey.buffer).not.toBe(kem.secretKey.buffer);
    expect(kem.publicKey.buffer.byteLength).toBe(kem.publicKey.byteLength);
    expect(kem.secretKey.buffer.byteLength).toBe(kem.secretKey.byteLength);

    const enc = pqc.mlKem1024Encapsulate({
      publicKey: kem.publicKey,
      seed: new Uint8Array(32).map((_, index) => 100 + index),
    });
    expect(enc.ciphertext.buffer).not.toBe(enc.sharedSecret.buffer);
    expect(enc.ciphertext.buffer.byteLength).toBe(enc.ciphertext.byteLength);
    expect(enc.sharedSecret.buffer.byteLength).toBe(
      enc.sharedSecret.byteLength,
    );

    // Every request envelope and raw response wire buffer must be zeroized.
    expect(capturedEnvelopes.length).toBe(3);
    expect(capturedResponses.length).toBe(3);
    for (const buffer of [...capturedEnvelopes, ...capturedResponses]) {
      expect(buffer.byteLength).toBeGreaterThan(0);
      expect(buffer.every((byte) => byte === 0)).toBe(true);
    }

    // Returned key material remains intact after wire-buffer zeroization.
    const message = new TextEncoder().encode("isolated buffers remain valid");
    const { signature } = pqc.mlDsa87Sign({
      message,
      secretKey: dsa.secretKey,
    });
    expect(
      pqc.mlDsa87Verify({ signature, message, publicKey: dsa.publicKey }).valid,
    ).toBe(true);
    const { sharedSecret } = pqc.mlKem1024Decapsulate({
      ciphertext: enc.ciphertext,
      secretKey: kem.secretKey,
    });
    expect(sharedSecret).toEqual(enc.sharedSecret);
  });

  test("wipes the request envelope even when the transport throws", () => {
    let capturedEnvelope: Uint8Array | undefined;
    const failingTransport: CoreWasmTransport = {
      coreVersion: () => "0.0.0-test",
      dispatch(requestBytes) {
        capturedEnvelope = requestBytes;
        throw new WebAssembly.RuntimeError("simulated trap");
      },
    };
    const pqc = createPqcClient(failingTransport);
    expect(() =>
      pqc.mlDsa87Keygen({
        seed: new Uint8Array(32).fill(0xab),
      }),
    ).toThrow("simulated trap");
    expect(capturedEnvelope).toBeDefined();
    expect(capturedEnvelope?.every((byte) => byte === 0)).toBe(true);
  });

  test("syncGlue.js omits external .wasm URL fallbacks and supports re-initialization", async () => {
    const pkgDir = resolve(import.meta.dir, "../pkg");
    const [syncGlueSource, wasmBytes] = await Promise.all([
      readFile(resolve(pkgDir, "syncGlue.js"), "utf8"),
      readFile(resolve(pkgDir, "tearleads_wasm_bg.wasm")),
    ]);
    expect(syncGlueSource).not.toContain("import.meta.url");
    expect(syncGlueSource).not.toContain("new URL(");
    expect(syncGlueSource).not.toContain("tearleads_wasm_bg.wasm");

    const { createWasmTransport, resetSync } = await import(
      resolve(pkgDir, "syncGlue.js")
    );
    const compiled = new WebAssembly.Module(wasmBytes);
    let getModuleCalls = 0;
    const transport = createWasmTransport(() => {
      getModuleCalls += 1;
      return compiled;
    });
    expect(transport.coreVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(getModuleCalls).toBe(1);

    // After resetting WASM state, a fresh transport re-instantiates cleanly.
    resetSync();
    const recovered = createWasmTransport(() => {
      getModuleCalls += 1;
      return compiled;
    });
    expect(recovered.coreVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(getModuleCalls).toBe(2);
  });
});
