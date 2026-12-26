import { describe, expect, test } from "bun:test";
import { openNativeMemoryEngine } from "@tearleads/core/native";
import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import {
  createDirectEngineTransport,
  createEngineClient,
  createWorkerEngineTransport,
  type EngineClient,
  type EngineClientCommand,
} from "../../engine";
import {
  LocalBroadcastHub,
  TestLockManager,
  waitUntil,
} from "../../sqlite/engine-worker/coLocatedEngine.testUtils";
import { createCoLocatedRustEngineCoordinator } from "../../sqlite/engine-worker/coLocatedRustEngineCoordinator";
import { createInMemoryEngineBlobStore } from "../../sqlite/engine-worker/coLocatedRustEngineWorker";
import {
  compileEngineWasm,
  createSharedDatabaseBackend,
  InProcessRustEngineWorker,
} from "../../sqlite/engine-worker/inProcessRustEngineWorker.testUtils";
import type { CoLocatedEngineOpenOptions } from "../../sqlite/engine-worker/protocol";
import {
  closeEngineRootIdentity,
  ensureEngineRootIdentity,
  retryOnceOnStaleEngineRootIdentity,
} from "./engineOpenIdentity";
import {
  INITIAL_ENGINE_OPEN_IDENTITY_STATE,
  transitionEngineOpenIdentityState,
} from "./engineOpenIdentityMachine";

async function makeRootIdentity(seedByte: number) {
  const signingKeyPair = generateSigningKeyPair(
    new Uint8Array(32).fill(seedByte),
  );
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  return { encapsulationKeyPair, signingFingerprint, signingKeyPair };
}

function createFakeClient(options?: {
  readonly onDispatch?: (
    command: EngineClientCommand,
    restart: () => void,
  ) => Promise<void> | void;
  readonly overrideFingerprint?: string;
}) {
  const methods: string[] = [];
  const restartListeners = new Set<() => void>();
  const restart = () => {
    for (const listener of restartListeners) listener();
  };
  const client = {
    async dispatch(command: EngineClientCommand) {
      methods.push(command.method);
      await options?.onDispatch?.(command, restart);
      if (command.method === "openIdentity") {
        const signingFingerprint =
          options?.overrideFingerprint ??
          (await toFingerprint(command.keyPairs.signingPublicKey));
        return {
          kind: "identityOpened" as const,
          result: {
            encapsulationFingerprint: "ee".repeat(32),
            signingFingerprint,
          },
        };
      }
      if (command.method === "closeIdentity") {
        return { kind: "identityClosed" as const };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
    onEngineRestart(listener: () => void) {
      restartListeners.add(listener);
      return () => restartListeners.delete(listener);
    },
  } as unknown as EngineClient;
  return { client, methods, restart };
}

describe("engineOpenIdentityMachine", () => {
  test("ignores stale completion events after restart or replacement", () => {
    const opening = transitionEngineOpenIdentityState(
      INITIAL_ENGINE_OPEN_IDENTITY_STATE,
      { fingerprint: "fp-a", requestId: 1, type: "startOpen" },
    );
    const restarted = transitionEngineOpenIdentityState(opening, {
      type: "engineRestarted",
    });
    expect(restarted).toEqual({ status: "closed" });
    expect(
      transitionEngineOpenIdentityState(restarted, {
        fingerprint: "fp-a",
        requestId: 1,
        type: "openSucceeded",
      }),
    ).toEqual({ status: "closed" });

    const opened = transitionEngineOpenIdentityState(opening, {
      fingerprint: "fp-a",
      requestId: 1,
      type: "openSucceeded",
    });
    expect(opened).toEqual({ fingerprint: "fp-a", status: "open" });
    const replacing = transitionEngineOpenIdentityState(opened, {
      fingerprint: "fp-b",
      requestId: 2,
      type: "startOpen",
    });
    expect(replacing).toEqual({
      fingerprint: "fp-b",
      requestId: 2,
      status: "opening",
    });
    expect(
      transitionEngineOpenIdentityState(replacing, {
        requestId: 2,
        type: "openFailed",
      }),
    ).toEqual({ status: "unknown" });

    const closing = transitionEngineOpenIdentityState(opened, {
      requestId: 3,
      type: "startClose",
    });
    expect(
      transitionEngineOpenIdentityState(closing, {
        requestId: 3,
        type: "closeFailed",
      }),
    ).toEqual({ status: "unknown" });
    expect(
      transitionEngineOpenIdentityState(closing, {
        requestId: 3,
        type: "closeSucceeded",
      }),
    ).toEqual({ status: "closed" });
    expect(
      transitionEngineOpenIdentityState(opened, { type: "invalidate" }),
    ).toEqual({ status: "unknown" });
    expect(
      transitionEngineOpenIdentityState(opening, { type: "invalidate" }),
    ).toEqual(opening);
  });
});

describe("engineOpenIdentity", () => {
  test("installs root keys once per engine and skips subsequent calls for the same identity", async () => {
    const id = await makeRootIdentity(7);
    const fake = createFakeClient();

    expect(await ensureEngineRootIdentity(fake.client, id)).toBe(
      id.signingFingerprint,
    );
    expect(await ensureEngineRootIdentity(fake.client, id)).toBe(
      id.signingFingerprint,
    );
    expect(fake.methods).toEqual(["openIdentity"]);
  });

  test("re-installs root keys after an engine restart and retries mid-open restarts", async () => {
    const id = await makeRootIdentity(8);
    let restartedOnce = false;
    const fake = createFakeClient({
      onDispatch(command, restart) {
        if (command.method === "openIdentity" && !restartedOnce) {
          restartedOnce = true;
          restart();
        }
      },
    });

    expect(await ensureEngineRootIdentity(fake.client, id)).toBe(
      id.signingFingerprint,
    );
    expect(fake.methods).toEqual(["openIdentity", "openIdentity"]);

    fake.restart();
    expect(await ensureEngineRootIdentity(fake.client, id)).toBe(
      id.signingFingerprint,
    );
    expect(fake.methods).toEqual([
      "openIdentity",
      "openIdentity",
      "openIdentity",
    ]);
  });

  test("does not return a stale open identity while a close is queued", async () => {
    const id = await makeRootIdentity(9);
    let resolveClose: (() => void) | undefined;
    const closeGate = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    const fake = createFakeClient({
      onDispatch(command) {
        if (command.method === "closeIdentity") {
          return closeGate;
        }
        return undefined;
      },
    });

    await ensureEngineRootIdentity(fake.client, id);
    const closing = closeEngineRootIdentity(fake.client);
    const reopening = ensureEngineRootIdentity(fake.client, id);
    resolveClose?.();
    await closing;
    expect(await reopening).toBe(id.signingFingerprint);
    expect(fake.methods).toEqual([
      "openIdentity",
      "closeIdentity",
      "openIdentity",
    ]);
  });

  test("leaves open state before replacing so a failed replacement forces a re-open", async () => {
    const idA = await makeRootIdentity(11);
    const idB = await makeRootIdentity(12);
    let failNextOpen = false;
    const fake = createFakeClient({
      onDispatch(command) {
        if (command.method === "openIdentity" && failNextOpen) {
          failNextOpen = false;
          throw new Error("replacement failed after overwriting state");
        }
      },
    });

    await ensureEngineRootIdentity(fake.client, idA);
    failNextOpen = true;
    await expect(ensureEngineRootIdentity(fake.client, idB)).rejects.toThrow(
      /replacement failed/i,
    );
    expect(await ensureEngineRootIdentity(fake.client, idA)).toBe(
      idA.signingFingerprint,
    );
    expect(fake.methods).toEqual([
      "openIdentity",
      "openIdentity",
      "openIdentity",
    ]);
  });

  test("closes previously opened root keys when switching to a device-backed identity", async () => {
    const id = await makeRootIdentity(13);
    const fake = createFakeClient();

    await ensureEngineRootIdentity(fake.client, id);
    expect(
      await ensureEngineRootIdentity(fake.client, {
        encapsulationKeyPair: null,
        signingFingerprint: id.signingFingerprint,
        signingKeyPair: null,
      }),
    ).toBeNull();
    expect(fake.methods).toEqual(["openIdentity", "closeIdentity"]);
  });

  test("retries closeIdentity for a device-backed identity after a failed close or open", async () => {
    const id = await makeRootIdentity(15);
    let failCloseOnce = true;
    let failOpenOnce = false;
    const fake = createFakeClient({
      onDispatch(command) {
        if (command.method === "closeIdentity" && failCloseOnce) {
          failCloseOnce = false;
          throw new Error("close timed out");
        }
        if (command.method === "openIdentity" && failOpenOnce) {
          failOpenOnce = false;
          throw new Error("open timed out");
        }
      },
    });

    await ensureEngineRootIdentity(fake.client, id);
    await expect(closeEngineRootIdentity(fake.client)).rejects.toThrow(
      /close timed out/i,
    );
    expect(
      await ensureEngineRootIdentity(fake.client, {
        encapsulationKeyPair: null,
        signingFingerprint: id.signingFingerprint,
        signingKeyPair: null,
      }),
    ).toBeNull();
    expect(fake.methods).toEqual([
      "openIdentity",
      "closeIdentity",
      "closeIdentity",
    ]);

    failOpenOnce = true;
    await expect(ensureEngineRootIdentity(fake.client, id)).rejects.toThrow(
      /open timed out/i,
    );
    expect(
      await ensureEngineRootIdentity(fake.client, {
        encapsulationKeyPair: null,
        signingFingerprint: id.signingFingerprint,
        signingKeyPair: null,
      }),
    ).toBeNull();
    expect(fake.methods).toEqual([
      "openIdentity",
      "closeIdentity",
      "closeIdentity",
      "openIdentity",
      "closeIdentity",
    ]);
  });

  test("re-opens root identity after leader database deletion promotes a follower", async () => {
    const id = await makeRootIdentity(16);
    const wasmModule = await compileEngineWasm();
    const backend = createSharedDatabaseBackend();
    const blobs = createInMemoryEngineBlobStore();
    const hub = new LocalBroadcastHub();
    const locks = new TestLockManager();
    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: "open-identity-delete-promote",
      key: "c".repeat(64),
      persistence: "memory",
      runtimePeerSeed: "open-id-seed",
      scopeKey: "scope-open-id-delete-promote",
    };
    const makeCoord = (tabId: string) =>
      createCoLocatedRustEngineCoordinator({
        createBroadcastChannel: (name) => hub.create(name),
        createWorker: () =>
          new InProcessRustEngineWorker(wasmModule, backend, blobs),
        locks,
        openOptions,
        tabId,
      });

    const coordA = makeCoord("tab-a");
    const coordB = makeCoord("tab-b");
    const clientB = createEngineClient(
      createWorkerEngineTransport(coordB, { closeCoordinatorOnClose: true }),
    );
    try {
      coordA.start();
      await waitUntil(() => coordA.getState().status === "leader");
      coordB.start();
      await waitUntil(() => {
        const st = coordB.getState();
        return st.status === "follower" && st.leaderId === "tab-a";
      });

      expect(await ensureEngineRootIdentity(clientB, id)).toBe(
        id.signingFingerprint,
      );
      await coordA.deleteDatabase();
      await waitUntil(() => coordB.getState().status === "leader");

      await clientB.dispatch({ method: "migrateSchema" });
      await clientB.dispatch({
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-promoted",
          userId: "u-promoted",
        },
        initialCrawl: false,
        method: "syncStart",
      });
      expect(await ensureEngineRootIdentity(clientB, id)).toBe(
        id.signingFingerprint,
      );
      const loginRes = await clientB.dispatch({
        input: {
          claimToken: "a".repeat(32),
          operation: "login",
          rootSigningKeyFingerprint: id.signingFingerprint,
          useOpenRootIdentity: true,
        },
        method: "remoteAuthWorkflow",
      });
      expect(loginRes.kind).toBe("syncStatus");
    } finally {
      await clientB.close();
      await coordA.close();
    }
  });

  test("re-opens once when another client on the same engine closes the open root identity", async () => {
    const id = await makeRootIdentity(17);
    const engine = openNativeMemoryEngine();
    const clientA = createEngineClient(createDirectEngineTransport(engine));
    const clientB = createEngineClient(createDirectEngineTransport(engine));
    try {
      await clientA.dispatch({ method: "migrateSchema" });
      await clientA.dispatch({
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-shared",
          userId: "u-shared",
        },
        initialCrawl: false,
        method: "syncStart",
      });

      expect(await ensureEngineRootIdentity(clientA, id)).toBe(
        id.signingFingerprint,
      );
      expect(await ensureEngineRootIdentity(clientB, id)).toBe(
        id.signingFingerprint,
      );
      await closeEngineRootIdentity(clientB);

      let attempts = 0;
      const loginRes = await retryOnceOnStaleEngineRootIdentity(
        clientA,
        async () => {
          attempts += 1;
          await ensureEngineRootIdentity(clientA, id);
          return clientA.dispatch({
            input: {
              claimToken: "b".repeat(32),
              operation: "login",
              rootSigningKeyFingerprint: id.signingFingerprint,
              useOpenRootIdentity: true,
            },
            method: "remoteAuthWorkflow",
          });
        },
      );
      expect(attempts).toBe(2);
      expect(loginRes.kind).toBe("syncStatus");
      if (loginRes.kind === "syncStatus") {
        const httpEff = loginRes.status.effects.find(
          (e) => e.type === "sendHttp",
        );
        if (httpEff?.type === "sendHttp") {
          engine.syncDeliverHttpError(httpEff.requestId, "test_abort", false);
        }
      }

      // Also recovers when another client replaces the engine's open identity
      // with a different fingerprint ("does not match").
      const idOther = await makeRootIdentity(18);
      expect(await ensureEngineRootIdentity(clientB, idOther)).toBe(
        idOther.signingFingerprint,
      );
      let mismatchAttempts = 0;
      const loginAfterSwap = await retryOnceOnStaleEngineRootIdentity(
        clientA,
        async () => {
          mismatchAttempts += 1;
          await ensureEngineRootIdentity(clientA, id);
          return clientA.dispatch({
            input: {
              claimToken: "c".repeat(32),
              operation: "login",
              rootSigningKeyFingerprint: id.signingFingerprint,
              useOpenRootIdentity: true,
            },
            method: "remoteAuthWorkflow",
          });
        },
      );
      expect(mismatchAttempts).toBe(2);
      expect(loginAfterSwap.kind).toBe("syncStatus");
    } finally {
      await clientB.close();
      await clientA.close();
      engine.close();
    }
  });

  test("fails closed and drops mismatched keys when fingerprint differs", async () => {
    const id = await makeRootIdentity(14);
    const fake = createFakeClient({ overrideFingerprint: "ff".repeat(32) });

    await expect(ensureEngineRootIdentity(fake.client, id)).rejects.toThrow(
      /fingerprint does not match/i,
    );
    expect(fake.methods).toEqual(["openIdentity", "closeIdentity"]);
  });
});
