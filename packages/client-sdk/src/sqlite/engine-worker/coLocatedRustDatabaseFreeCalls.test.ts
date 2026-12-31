import { describe, expect, test } from "bun:test";
import {
  createAsyncEngineProtoClients,
  IdentityCheckStatus,
} from "@tearleads/core/engine-wasm";
import {
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import { readEngineWasm } from "@tearleads/test-utils";
import {
  type CoLocatedRustEngineWorkerHost,
  createCoLocatedRustEngineWorkerHost,
} from "./coLocatedRustEngineWorker";
import { realSqliteWasmBackend } from "./tests/coLocatedEngine.testUtils";

const ENGINE_WASM_URL = new URL(
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
  import.meta.url,
);
const PHRASE = `${"abandon ".repeat(23)}art`;

async function createWorker(
  options: {
    readonly fillRandomBytes?: (dest: Uint8Array) => void;
    readonly wasmModule?:
      | Uint8Array
      | WebAssembly.Module
      | (() => Promise<Uint8Array | WebAssembly.Module>);
  } = {},
): Promise<CoLocatedRustEngineWorkerHost> {
  return createCoLocatedRustEngineWorkerHost({
    backend: realSqliteWasmBackend,
    wasmModule: readEngineWasm(ENGINE_WASM_URL),
    ...options,
  });
}

/** The engine's calls, sent to the worker as the frames that a tab forwards. */
function callsOf(host: CoLocatedRustEngineWorkerHost) {
  return createAsyncEngineProtoClients({
    async dispatch(bytes) {
      const answer = await host.dispatch({ bytes, id: 1, method: "rawProto" });
      if (!answer.ok) throw new Error(answer.error);
      if (answer.payload.kind !== "rawProto") throw new Error("no frame");
      return answer.payload.bytes;
    },
  });
}

async function open(host: CoLocatedRustEngineWorkerHost): Promise<void> {
  const opened = await host.dispatch({
    id: 2,
    method: "open",
    options: {
      cipher: "chacha20",
      dbName: "database-free-calls-test",
      key: "7".repeat(64),
      persistence: "memory",
      scopeKey: "scope-database-free",
    },
  });
  if (!opened.ok) throw new Error(opened.error);
}

describe("engine calls without a database", () => {
  test("a worker with no database derives and checks the keys that the page derives", async () => {
    const host = await createWorker();
    try {
      const { identity, system } = callsOf(host);
      const derived = await identity.deriveIdentity({ seedPhrase: PHRASE });
      const page = generateIdentityKeyPairsFromSeedPhrase(PHRASE);
      expect(derived.seedPhrase).toBe(page.seedPhrase);
      expect(derived.signingFingerprint).toBe(
        await toFingerprint(page.signingKeyPair.signingPublicKey),
      );
      expect(derived.keyPairs).toMatchObject({
        encapsulationPublicKey: page.encapsulationKeyPair.publicKey,
        encapsulationSecretKey: page.encapsulationKeyPair.secretKey,
        signingPublicKey: page.signingKeyPair.signingPublicKey,
        signingSecretKey: page.signingKeyPair.signingPrivateKey,
      });

      const valid = await identity.checkIdentity({
        keyPairs: derived.keyPairs,
        seedPhrase: `  ${PHRASE.toUpperCase()}  `,
      });
      expect(valid.status).toBe(IdentityCheckStatus.VALID);
      expect(valid.signingFingerprint).toBe(derived.signingFingerprint);
      expect(valid.seedPhrase).toBe(PHRASE);

      const other = await identity.createIdentity({});
      if (!derived.keyPairs || !other.keyPairs) {
        throw new Error("Expected key pairs from engine.");
      }
      const mismatched = await identity.checkIdentity({
        keyPairs: {
          ...derived.keyPairs,
          signingSecretKey: other.keyPairs.signingSecretKey,
        },
      });
      expect(mismatched.status).toBe(IdentityCheckStatus.SIGNING_KEYS_DIFFER);

      expect(host.state.status).toBe("closed");
      // Every other call still waits for a database.
      await expect(system.getVersion({})).rejects.toThrow("is not open");
    } finally {
      host.dispose();
    }
  });

  test("the open engine is not asked, and an in-engine failure leaves it open", async () => {
    let failOnCall = 0;
    let callsAfterArm = 0;
    const host = await createWorker({
      fillRandomBytes(dest) {
        if (failOnCall > 0) {
          callsAfterArm += 1;
          if (callsAfterArm === failOnCall) {
            throw new Error("no random bytes");
          }
        }
        crypto.getRandomValues(dest);
      },
    });
    try {
      await open(host);
      if (host.state.status !== "open") throw new Error("not open");
      const asked: Uint8Array[] = [];
      const { engine } = host.state;
      const callOpenEngine = engine.callRawProto;
      Object.assign(engine, {
        callRawProto(bytes: Uint8Array) {
          asked.push(bytes);
          return callOpenEngine(bytes);
        },
      });
      const { identity, system } = callsOf(host);
      const created = await identity.createIdentity({});
      expect(created.seedPhrase.split(" ")).toHaveLength(24);

      // Call 1 fills the ephemeral blob key during WASM host setup; call 2 is
      // `host_random_bytes` inside `callRawProto` for `CreateIdentity`.
      failOnCall = 2;
      await expect(identity.createIdentity({})).rejects.toThrow();
      expect(callsAfterArm).toBe(2);
      expect(asked).toEqual([]);

      await system.getVersion({});
      expect(asked).toHaveLength(1);
      expect(host.state.status).toBe("open");
    } finally {
      host.dispose();
    }
  });

  test("a worker that was disposed answers nothing, including mid-WASM load", async () => {
    const host = await createWorker();
    host.dispose();
    await expect(callsOf(host).identity.createIdentity({})).rejects.toThrow(
      "has been disposed",
    );

    const wasmLoaded = Promise.withResolvers<Uint8Array>();
    let randomCalls = 0;
    const racing = await createWorker({
      fillRandomBytes(dest) {
        randomCalls += 1;
        crypto.getRandomValues(dest);
      },
      wasmModule: () => wasmLoaded.promise,
    });
    const pending = callsOf(racing).identity.deriveIdentity({
      seedPhrase: PHRASE,
    });
    // Flush the worker queue microtask so `runRawProto` reaches `await resolveWasmModule()`.
    await Promise.resolve();
    racing.dispose();
    wasmLoaded.resolve(readEngineWasm(ENGINE_WASM_URL));
    await expect(pending).rejects.toThrow("has been disposed");
    expect(randomCalls).toBe(0);
  });
});
