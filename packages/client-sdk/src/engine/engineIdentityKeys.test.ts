import { beforeAll, describe, expect, test } from "bun:test";
import { createEngineWasmWorkerHost } from "@tearleads/core/engine-wasm";
import {
  createIdentitySeedPhraseFromEntropy,
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import { createIdentityKeyPackage } from "../client/identity/keyPackage";
import { createInMemoryEngineBlobStore } from "../sqlite/engine-worker/coLocatedRustEngineWorker";
import type {
  CoLocatedRustDedicatedWorker,
  CoLocatedRustWorkerRequest,
} from "../sqlite/engine-worker/coLocatedRustWorkerProtocol";
import {
  compileEngineWasm,
  createSharedDatabaseBackend,
  InProcessRustEngineWorker,
} from "../sqlite/engine-worker/inProcessRustEngineWorker.testUtils";
import { askShortLivedRustEngineWorker } from "../sqlite/engine-worker/shortLivedRustEngineWorker";
import {
  createBrowserEngineIdentityKeys,
  createNativeEngineIdentityKeys,
} from "./engineIdentityKeys";

const PHRASE = `${"abandon ".repeat(23)}art`;
let wasmModule: WebAssembly.Module;

beforeAll(async () => {
  wasmModule = await compileEngineWasm();
});

/** Identity calls over the real engine, and every worker they started. */
function identityKeys(options: { readonly silent?: boolean } = {}) {
  const workers: InProcessRustEngineWorker[] = [];
  const frames: Uint8Array[] = [];
  class TrackedWorker extends InProcessRustEngineWorker {
    constructor() {
      super(
        wasmModule,
        createSharedDatabaseBackend(),
        createInMemoryEngineBlobStore(),
      );
      workers.push(this);
    }
    override postMessage(
      posted: CoLocatedRustWorkerRequest,
      transfer?: Transferable[],
    ): void {
      if (posted.method === "rawProto") frames.push(posted.bytes);
      if (options.silent !== true) super.postMessage(posted, transfer);
    }
  }
  const keys = createBrowserEngineIdentityKeys({
    commandTimeoutMs: options.silent === true ? 5 : 10_000,
    workerConstructor: TrackedWorker,
  });
  return { frames, keys, workers };
}

describe("identity keys from an engine without a database", () => {
  test("a phrase derives the same identity as on the page", async () => {
    const { frames, keys, workers } = identityKeys();
    const page = generateIdentityKeyPairsFromSeedPhrase(PHRASE);
    const signingFingerprint = await toFingerprint(
      page.signingKeyPair.signingPublicKey,
    );

    expect(await keys.derive(`  ${PHRASE.toUpperCase()} `)).toEqual({
      ...page,
      signingFingerprint,
    });
    expect(await keys.derivePublic(PHRASE)).toEqual({
      encapsulationPublicKey: page.encapsulationKeyPair.publicKey,
      signingFingerprint,
      signingPublicKey: page.signingKeyPair.signingPublicKey,
    });

    // Each call had a worker of its own, and moved its frame there.
    expect(workers.map(({ terminated }) => terminated)).toEqual([true, true]);
    expect(frames.map(({ byteLength }) => byteLength)).toEqual([0, 0]);
  });

  test("a new identity comes with the phrase that derives it", async () => {
    const { keys } = identityKeys();
    const created = await keys.create();
    expect(await keys.derive(created.seedPhrase)).toEqual(created);
    expect((await keys.create()).seedPhrase).not.toBe(created.seedPhrase);
  });

  test("a phrase that is none is refused as on the page", async () => {
    const { keys, workers } = identityKeys();
    for (const phrase of ["abandon art", `${"abandon ".repeat(23)}abandon`]) {
      let pageError: unknown;
      try {
        generateIdentityKeyPairsFromSeedPhrase(phrase);
      } catch (error) {
        pageError = error;
      }
      if (!(pageError instanceof Error)) throw new Error("the page took it");
      await expect(keys.derive(phrase)).rejects.toThrow(pageError.message);
      await expect(keys.derivePublic(phrase)).rejects.toThrow(
        pageError.message,
      );
    }
    expect(workers.every(({ terminated }) => terminated)).toBe(true);
  });

  test("a worker that never answers is given up and ended", async () => {
    const { frames, keys, workers } = identityKeys({ silent: true });
    await expect(keys.derive(PHRASE)).rejects.toThrow("timed out after 5ms");
    expect(workers.map(({ terminated }) => terminated)).toEqual([true]);
    // Nothing took this frame, so it is still here, but without the phrase.
    expect(frames[0]?.every((byte) => byte === 0)).toBe(true);
  });

  test("a worker that breaks is reported", async () => {
    const { keys, workers } = identityKeys();
    const created = keys.create();
    workers[0]?.crash();
    await expect(created).rejects.toThrow("worker crashed");
  });

  test("short-lived worker wipes non-transferred frames, late responses, and sync error+throw", async () => {
    const lateResponseBytes = new Uint8Array([9, 8, 7, 6]);
    const backing = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const slicedFrame = backing.subarray(1, 5);
    let sawZeroedImmediately = false;
    class LateAndSliceWorker implements CoLocatedRustDedicatedWorker {
      private onMessage: ((event: MessageEvent<unknown>) => void) | null = null;
      private onError: ((event: Event) => void) | null = null;
      addEventListener(
        type: "message" | "error",
        listener:
          | ((event: MessageEvent<unknown>) => void)
          | ((e: Event) => void),
      ): void {
        if (type === "message") {
          this.onMessage = listener as (event: MessageEvent<unknown>) => void;
        } else {
          this.onError = listener as (event: Event) => void;
        }
      }
      removeEventListener(): void {}
      postMessage(): void {
        // Trigger an error synchronously, then deliver a late rawProto response
        // on the same listener before returning.
        this.onError?.(new ErrorEvent("error", { message: "boom" }));
        this.onMessage?.(
          new MessageEvent("message", {
            data: {
              id: 1,
              ok: true,
              payload: { bytes: lateResponseBytes, kind: "rawProto" },
            },
          }),
        );
        throw new Error("postMessage failed");
      }
      terminate(): void {
        sawZeroedImmediately = slicedFrame.every((byte) => byte === 0);
      }
    }

    await expect(
      askShortLivedRustEngineWorker(
        { workerConstructor: LateAndSliceWorker },
        { bytes: slicedFrame, id: 1, method: "rawProto" },
        "short-lived test",
      ),
    ).rejects.toThrow("postMessage failed");
    expect(sawZeroedImmediately).toBe(true);
    expect(lateResponseBytes.every((byte) => byte === 0)).toBe(true);
  });
});

describe("identity keys from a native shell's engine", () => {
  function nativeShell(
    call: (requestBytes: Uint8Array) => Promise<Uint8Array>,
    close: () => Promise<void> = async () => undefined,
  ) {
    const steps: string[] = [];
    const ids = new Set<string>();
    const keys = createNativeEngineIdentityKeys({
      call(connectionId, requestBytes) {
        ids.add(connectionId);
        steps.push("call");
        return call(requestBytes);
      },
      async close(connectionId) {
        ids.add(connectionId);
        steps.push("close");
        await close();
      },
      async open(connectionId, { persistence }) {
        ids.add(connectionId);
        steps.push(`open in ${persistence}`);
      },
    });
    return { ids, keys, steps };
  }

  test("the engine is closed after a call that failed, without masking its error", async () => {
    const { ids, keys, steps } = nativeShell(
      async () => {
        throw new Error("the bridge broke");
      },
      async () => {
        throw new Error("close also failed");
      },
    );
    await expect(keys.create()).rejects.toThrow("the bridge broke");
    expect(steps).toEqual(["open in memory", "call", "close"]);
    expect(ids.size).toBe(1);
  });

  test("a close failure after a valid call still returns the identity and zeroes the response frame", async () => {
    const responseFrames: Uint8Array[] = [];
    const { keys, steps } = nativeShell(
      async (requestBytes) => {
        const refuse = (): never => {
          throw new Error("no storage");
        };
        const engine = createEngineWasmWorkerHost({
          blobs: { deleteBlob: refuse, readBlob: refuse, writeBlob: refuse },
          database: { changes: refuse, exec: refuse },
          wasmModule,
        });
        try {
          const frame = engine.callRawProto(requestBytes);
          responseFrames.push(frame);
          return frame;
        } finally {
          engine.dispose();
        }
      },
      async () => {
        throw new Error("close failed");
      },
    );
    const derived = await keys.derive(PHRASE);
    expect(derived.seedPhrase).toBe(PHRASE);
    expect(steps).toEqual(["open in memory", "call", "close"]);
    expect(responseFrames).toHaveLength(1);
    expect(responseFrames[0]?.every((byte) => byte === 0)).toBe(true);
  });
});

describe("checking a key package from outside", () => {
  const OTHER_PHRASE = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0xcd),
  );

  async function rootPackage(phrase = PHRASE) {
    const created = await createIdentityKeyPackage({
      ...generateIdentityKeyPairsFromSeedPhrase(phrase),
      signingFingerprint: null,
    });
    if (created.version !== 1) throw new Error("Expected a root-key package.");
    return created;
  }

  test("accepts keys that belong together and tidies the phrase", async () => {
    const { keys } = identityKeys();
    const saved = await rootPackage();
    expect(
      await keys.checkPackage({ ...saved, seedPhrase: PHRASE.toUpperCase() }),
    ).toEqual(saved);
    const { seedPhrase: _, ...withoutPhrase } = saved;
    expect(await keys.checkPackage(withoutPhrase)).toEqual(withoutPhrase);
  });

  test("refuses keys and phrases that do not belong together", async () => {
    const { keys } = identityKeys();
    const saved = await rootPackage();
    const other = await rootPackage(OTHER_PHRASE);
    const refused: readonly [object, string][] = [
      [
        {
          signingKeyPair: {
            ...saved.signingKeyPair,
            signingPrivateKey: other.signingKeyPair.signingPrivateKey,
          },
        },
        "signing private key does not match the public key",
      ],
      [
        {
          encapsulationKeyPair: {
            ...saved.encapsulationKeyPair,
            secretKey: other.encapsulationKeyPair.secretKey,
          },
        },
        "encapsulation secret key does not match the public key",
      ],
      [{ seedPhrase: "not a phrase" }, "seed phrase is invalid"],
      [
        { seedPhrase: OTHER_PHRASE },
        "seed phrase does not match the key pairs",
      ],
      [
        { signingFingerprint: other.signingFingerprint },
        "signing fingerprint does not match the public key",
      ],
    ];
    for (const [change, fault] of refused) {
      await expect(keys.checkPackage({ ...saved, ...change })).rejects.toThrow(
        `Invalid identity key package: ${fault}`,
      );
    }
  });

  test("a package without secret keys needs no engine", async () => {
    const { keys, workers } = identityKeys();
    const saved = await rootPackage();
    const deviceBacked = {
      createdAt: saved.createdAt,
      format: saved.format,
      rootRecoveryPublicKey: saved.encapsulationKeyPair.publicKey,
      rootSigningPublicKey: saved.signingKeyPair.signingPublicKey,
      signingFingerprint: saved.signingFingerprint,
      version: 2 as const,
    };
    expect(await keys.checkPackage(deviceBacked)).toEqual(deviceBacked);
    expect(workers).toHaveLength(0);
  });
});
