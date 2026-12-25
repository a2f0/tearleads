import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import * as wasmRuntime from "../scripts/wasmRuntime";
import {
  getWasmRuntimeMemory,
  INITIAL_WASM_RUNTIME_STATE,
  transitionWasmRuntimeState,
} from "../scripts/wasmRuntimeState";
import { loadLocalWasmTransport } from "./bunLoader";
import { createPqcClient } from "./pqcClient";
import type { CoreWasmTransport } from "./transport";
import type * as SyncGlueContract from "./wasmBindgen";

function encodeUleb128(value: number): number[] {
  const out: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) {
      byte |= 0x80;
    }
    out.push(byte);
  } while (remaining !== 0);
  return out;
}

function encodeExport(name: string, kind: number, index: number): number[] {
  const encoded = new TextEncoder().encode(name);
  return [...encodeUleb128(encoded.length), ...encoded, kind, index];
}

function encodeSection(id: number, body: number[]): number[] {
  return [id, ...encodeUleb128(body.length), ...body];
}

/**
 * Builds minimal valid WebAssembly modules matching the 6-symbol `tearleads-wasm`
 * ABI with 1 page of linear memory initialized to `[0xde, 0xad, 0xbe, 0xef]` at
 * offset 0 for each fault mode:
 * - `"trap"`: `tearleads_wasm_core_version_ptr` executes `unreachable`
 * - `"stack-overflow"`: `tearleads_wasm_core_version_ptr` recurses infinitely
 * - `"init-trap"`: WASM `start` section executes `unreachable` during instantiation
 * - `"missing-export"`: exports `memory` but omits `tearleads_wasm_dispatch`
 */
function buildFaultModule(
  mode: "trap" | "stack-overflow" | "init-trap" | "missing-export",
): WebAssembly.Module {
  const exportEntries: number[][] = [
    encodeExport("memory", 2, 0),
    encodeExport("tearleads_wasm_alloc", 0, 1),
    encodeExport("tearleads_wasm_free", 0, 2),
    encodeExport("tearleads_wasm_result_len", 0, 3),
    encodeExport("tearleads_wasm_core_version_ptr", 0, 4),
    encodeExport("tearleads_wasm_core_version_len", 0, 3),
  ];
  if (mode !== "missing-export") {
    exportEntries.push(encodeExport("tearleads_wasm_dispatch", 0, 5));
  }
  const exportsBody = [exportEntries.length, ...exportEntries.flat()];

  // Function bodies:
  // fn0: start () -> ()
  // fn1: alloc (i32) -> i32
  // fn2: free (i32, i32) -> ()
  // fn3: result_len / core_version_len () -> i32
  // fn4: core_version_ptr () -> i32
  // fn5: dispatch (i32, i32) -> i32
  const nopVoid = [2, 0, 0x0b];
  const unreachableVoid = [3, 0, 0x00, 0x0b];
  const returnZero = [4, 0, 0x41, 0x00, 0x0b];
  const unreachableI32 = [3, 0, 0x00, 0x0b];
  const recurseI32 = [4, 0, 0x10, 0x04, 0x0b];

  const fn0 = mode === "init-trap" ? unreachableVoid : nopVoid;
  const fn4 =
    mode === "trap"
      ? unreachableI32
      : mode === "stack-overflow"
        ? recurseI32
        : returnZero;

  // Type indices:
  // 0: () -> ()
  // 1: (i32) -> i32
  // 2: (i32, i32) -> ()
  // 3: () -> i32
  // 4: (i32, i32) -> i32
  const typeSection = encodeSection(
    1,
    [
      5, 0x60, 0, 0, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 0, 0x60, 0, 1,
      0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f,
    ],
  );
  const functionSection = encodeSection(3, [6, 0, 1, 2, 3, 3, 4]);
  const memorySection = encodeSection(5, [1, 0, 1]);
  const exportSection = encodeSection(7, exportsBody);
  const startSection = mode === "init-trap" ? encodeSection(8, [0]) : [];
  const codeSection = encodeSection(10, [
    6,
    ...fn0,
    ...returnZero,
    ...nopVoid,
    ...returnZero,
    ...fn4,
    ...returnZero,
  ]);
  const dataSection = encodeSection(
    11,
    [1, 0, 0x41, 0, 0x0b, 4, 0xde, 0xad, 0xbe, 0xef],
  );

  return new WebAssembly.Module(
    new Uint8Array([
      0x00,
      0x61,
      0x73,
      0x6d,
      0x01,
      0x00,
      0x00,
      0x00,
      ...typeSection,
      ...functionSection,
      ...memorySection,
      ...exportSection,
      ...startSection,
      ...codeSection,
      ...dataSection,
    ]),
  );
}

describe("@tearleads/core RPC secret isolation and sync glue", () => {
  test("wasmRuntime matches the published src/wasmBindgen.d.ts contract and transitions explicitly", () => {
    const contract: typeof SyncGlueContract = wasmRuntime;
    expect(typeof contract.createIsolatedWasmTransport).toBe("function");
    expect(typeof contract.createWasmTransport).toBe("function");
    expect(typeof contract.initSync).toBe("function");
    expect(typeof contract.resetSync).toBe("function");
    expect(typeof contract.dispatch).toBe("function");
    expect(typeof contract.core_version).toBe("function");

    const memory = new WebAssembly.Memory({ initial: 1 });
    expect(getWasmRuntimeMemory(INITIAL_WASM_RUNTIME_STATE)).toBeUndefined();
    const invalid = transitionWasmRuntimeState(INITIAL_WASM_RUNTIME_STATE, {
      memory,
      type: "memoryCaptured",
    });
    expect(invalid.status).toBe("invalid");
    expect(getWasmRuntimeMemory(invalid)).toBe(memory);
    const reset = transitionWasmRuntimeState(invalid, { type: "reset" });
    expect(reset).toEqual(INITIAL_WASM_RUNTIME_STATE);
  });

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

  test("compiled WASM has zero host imports and wipes secret keygen request/response bytes from linear memory", async () => {
    const pkgDir = resolve(import.meta.dir, "../pkg");
    const wasmBytes = await readFile(resolve(pkgDir, "tearleads_wasm_bg.wasm"));
    const realModule = new WebAssembly.Module(wasmBytes);
    expect(WebAssembly.Module.imports(realModule)).toEqual([]);

    const { createWasmTransport, resetSync } = (await import(
      resolve(pkgDir, "syncGlue.js")
    )) as typeof SyncGlueContract;
    resetSync();

    const OriginalInstance = WebAssembly.Instance;
    let liveMemory: WebAssembly.Memory | undefined;
    WebAssembly.Instance = new Proxy(OriginalInstance, {
      construct(target, args, newTarget) {
        const instance: WebAssembly.Instance = Reflect.construct(
          target,
          args,
          newTarget,
        );
        const memory: unknown = Reflect.get(instance.exports, "memory");
        if (memory instanceof WebAssembly.Memory) {
          liveMemory = memory;
        }
        return instance;
      },
    });
    const containsBytes = (haystack: Uint8Array, needle: Uint8Array) => {
      for (let i = 0; i + needle.length <= haystack.length; i += 1) {
        let match = true;
        for (let j = 0; j < needle.length; j += 1) {
          if (haystack[i + j] !== needle[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          return true;
        }
      }
      return false;
    };
    try {
      const transport = createWasmTransport(() => realModule);
      const seed = new Uint8Array(32).map(
        (_, index) => (index * 37 + 11) & 0xff,
      );
      const { secretKey } = createPqcClient(transport).mlDsa87Keygen({ seed });
      expect(secretKey.byteLength).toBe(4896);
      expect(liveMemory).toBeDefined();

      // Search for interior slices well past dlmalloc's 8-byte free-list header
      // so free-list pointer overwrites cannot mask an unwiped response buffer.
      const haystack = new Uint8Array(liveMemory?.buffer ?? new ArrayBuffer(0));
      const secretSlices = [
        seed.subarray(8, 32),
        secretKey.subarray(256, 288),
        secretKey.subarray(2048, 2080),
        secretKey.subarray(4096, 4128),
      ];
      for (const slice of secretSlices) {
        expect(containsBytes(haystack, slice)).toBe(false);
      }
    } finally {
      WebAssembly.Instance = OriginalInstance;
      resetSync();
    }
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

    const { createWasmTransport, resetSync } = (await import(
      resolve(pkgDir, "syncGlue.js")
    )) as typeof SyncGlueContract;
    const realModule = new WebAssembly.Module(wasmBytes);

    const runRecoveryScenario = (
      mode: "trap" | "init-trap" | "stack-overflow" | "missing-export",
    ) => {
      resetSync();
      const faultModule = buildFaultModule(mode);
      let getModuleCalls = 0;
      const getModule = () => {
        getModuleCalls += 1;
        return getModuleCalls === 1 ? faultModule : realModule;
      };
      const transportA = createWasmTransport(getModule);
      const transportB = createWasmTransport(getModule);

      // Capture the faulting instance's linear memory when instantiation succeeds.
      const OriginalInstance = WebAssembly.Instance;
      let faultMemory: WebAssembly.Memory | undefined;
      WebAssembly.Instance = new Proxy(OriginalInstance, {
        construct(target, args, newTarget) {
          const instance: WebAssembly.Instance = Reflect.construct(
            target,
            args,
            newTarget,
          );
          if (faultMemory === undefined) {
            const memory: unknown = Reflect.get(instance.exports, "memory");
            if (memory instanceof WebAssembly.Memory) {
              faultMemory = memory;
            }
          }
          return instance;
        },
      });
      let caught: unknown;
      try {
        transportA.coreVersion();
      } catch (error) {
        caught = error;
      } finally {
        WebAssembly.Instance = OriginalInstance;
      }

      if (mode === "stack-overflow") {
        expect(caught).toBeInstanceOf(RangeError);
        expect(caught).not.toBeInstanceOf(WebAssembly.RuntimeError);
      } else if (mode === "missing-export") {
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toContain("tearleads_wasm_dispatch");
      } else {
        expect(caught).toBeInstanceOf(WebAssembly.RuntimeError);
      }
      expect(getModuleCalls).toBe(1);
      if (mode !== "init-trap") {
        expect(faultMemory).toBeDefined();
        expect(
          new Uint8Array(faultMemory?.buffer ?? new ArrayBuffer(0)).every(
            (byte) => byte === 0,
          ),
        ).toBe(true);
      }

      // Both transports share module-wide initialization state, so a sibling
      // transport re-instantiates cleanly and subsequent calls reuse it.
      expect(transportB.coreVersion()).toMatch(/^\d+\.\d+\.\d+/);
      expect(getModuleCalls).toBe(2);
      expect(transportA.coreVersion()).toMatch(/^\d+\.\d+\.\d+/);
      expect(getModuleCalls).toBe(2);
    };

    runRecoveryScenario("trap");
    runRecoveryScenario("init-trap");
    runRecoveryScenario("stack-overflow");
    runRecoveryScenario("missing-export");
  });
});
