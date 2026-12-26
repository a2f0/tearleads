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

function createFakeClient(options?: { readonly overrideFingerprint?: string }) {
  const methods: string[] = [];
  const restartListeners = new Set<() => void>();
  const client = {
    async dispatch(command: EngineClientCommand) {
      methods.push(command.method);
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
  return {
    client,
    methods,
    restart() {
      for (const listener of restartListeners) listener();
    },
  };
}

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

  test("re-installs root keys after an engine restart", async () => {
    const id = await makeRootIdentity(8);
    const fake = createFakeClient();

    expect(await ensureEngineRootIdentity(fake.client, id)).toBe(
      id.signingFingerprint,
    );
    fake.restart();
    expect(await ensureEngineRootIdentity(fake.client, id)).toBe(
      id.signingFingerprint,
    );
    expect(fake.methods).toEqual(["openIdentity", "openIdentity"]);
  });

  test("closes previously opened root keys when switching to a device-backed identity", async () => {
    const id = await makeRootIdentity(9);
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

    await closeEngineRootIdentity(fake.client);
    expect(fake.methods).toEqual([
      "openIdentity",
      "closeIdentity",
      "closeIdentity",
    ]);
  });

  test("fails closed when the engine reports a mismatched signing fingerprint", async () => {
    const id = await makeRootIdentity(10);
    const fake = createFakeClient({ overrideFingerprint: "ff".repeat(32) });

    await expect(ensureEngineRootIdentity(fake.client, id)).rejects.toThrow(
      /fingerprint does not match/i,
    );
  });
});
