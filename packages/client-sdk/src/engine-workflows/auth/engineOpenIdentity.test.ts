import { describe, expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import type { EngineClient, EngineClientCommand } from "../../engine";
import {
  closeEngineRootIdentity,
  ensureEngineRootIdentity,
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

  test("fails closed and drops mismatched keys when fingerprint differs", async () => {
    const id = await makeRootIdentity(14);
    const fake = createFakeClient({ overrideFingerprint: "ff".repeat(32) });

    await expect(ensureEngineRootIdentity(fake.client, id)).rejects.toThrow(
      /fingerprint does not match/i,
    );
    expect(fake.methods).toEqual(["openIdentity", "closeIdentity"]);
  });
});
