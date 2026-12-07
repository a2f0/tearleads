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

  test("syncGlue.js omits external .wasm URL fallbacks and recovers from WebAssembly traps", async () => {
    const pkgDir = resolve(import.meta.dir, "../pkg");
    const [syncGlueSource, wasmBytes] = await Promise.all([
      readFile(resolve(pkgDir, "syncGlue.js"), "utf8"),
      readFile(resolve(pkgDir, "tearleads_wasm_bg.wasm")),
    ]);
    expect(syncGlueSource).not.toContain("import.meta.url");
    expect(syncGlueSource).not.toContain("new URL(");
    expect(syncGlueSource).not.toContain("tearleads_wasm_bg.wasm");

    // Minimal valid WebAssembly module exporting memory (1 page initialized
    // with nonzero bytes [0xde, 0xad, 0xbe, 0xef] at offset 0), no-op
    // __wbindgen_start and __wbindgen_free, and a core_version function that
    // executes `unreachable` to trigger a genuine WebAssembly.RuntimeError.
    const encodeExport = (name: string, kind: number, index: number) => {
      const encoded = new TextEncoder().encode(name);
      return [encoded.length, ...encoded, kind, index];
    };
    const section = (id: number, body: number[]) => [id, body.length, ...body];
    const exportsBody = [
      4,
      ...encodeExport("memory", 2, 0),
      ...encodeExport("__wbindgen_start", 0, 0),
      ...encodeExport("core_version", 0, 1),
      ...encodeExport("__wbindgen_free", 0, 2),
    ];
    const trappingModule = new WebAssembly.Module(
      new Uint8Array([
        0x00,
        0x61,
        0x73,
        0x6d,
        0x01,
        0x00,
        0x00,
        0x00,
        // Types: 0 = () -> (), 1 = (i32, i32, i32) -> ()
        ...section(1, [2, 0x60, 0, 0, 0x60, 3, 0x7f, 0x7f, 0x7f, 0]),
        // Functions: fn0=type0, fn1=type0, fn2=type1
        ...section(3, [3, 0, 0, 1]),
        ...section(5, [1, 0, 1]),
        ...section(7, exportsBody),
        // Code: fn0=nop, fn1=unreachable, fn2=nop
        ...section(10, [3, 2, 0, 0x0b, 3, 0, 0x00, 0x0b, 2, 0, 0x0b]),
        // Data: memory 0, offset i32.const 0, 4 nonzero sentinel bytes
        ...section(11, [1, 0, 0x41, 0, 0x0b, 4, 0xde, 0xad, 0xbe, 0xef]),
      ]),
    );

    const { createWasmTransport, resetSync } = await import(
      resolve(pkgDir, "syncGlue.js")
    );
    resetSync();
    const realModule = new WebAssembly.Module(wasmBytes);
    let getModuleCalls = 0;
    const getModule = () => {
      getModuleCalls += 1;
      return getModuleCalls === 1 ? trappingModule : realModule;
    };
    const transportA = createWasmTransport(getModule);
    const transportB = createWasmTransport(getModule);

    // Capture the trapping WebAssembly instance's linear memory so we can verify
    // resetSync zeroizes it on trap.
    const OriginalInstance = WebAssembly.Instance;
    let trappedMemory: WebAssembly.Memory | undefined;
    WebAssembly.Instance = new Proxy(OriginalInstance, {
      construct(target, args, newTarget) {
        const instance: WebAssembly.Instance = Reflect.construct(
          target,
          args,
          newTarget,
        );
        if (trappedMemory === undefined) {
          const memory: unknown = Reflect.get(instance.exports, "memory");
          if (memory instanceof WebAssembly.Memory) {
            trappedMemory = memory;
          }
        }
        return instance;
      },
    });
    try {
      // First call traps with a real WebAssembly.RuntimeError inside callWithRecovery.
      expect(() => transportA.coreVersion()).toThrow(WebAssembly.RuntimeError);
    } finally {
      WebAssembly.Instance = OriginalInstance;
    }
    expect(getModuleCalls).toBe(1);
    expect(trappedMemory).toBeDefined();
    expect(
      new Uint8Array(trappedMemory?.buffer ?? new ArrayBuffer(0)).every(
        (byte) => byte === 0,
      ),
    ).toBe(true);

    // A sibling transport re-instantiates cleanly because state is shared via
    // module-wide `wasm === undefined`, not a stale per-transport boolean.
    expect(transportB.coreVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(getModuleCalls).toBe(2);

    // Both transports reuse the recovered instance without re-instantiating.
    expect(transportA.coreVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(getModuleCalls).toBe(2);
  });
});
