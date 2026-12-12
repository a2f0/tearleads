import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  createIdentitySeedPhraseFromEntropy,
  createUserKeyEpochSecret,
  generateIdentityKeyPairsFromSeedPhrase,
  generateUserDeviceKeys,
  openUserDeviceDescriptor,
  type UserDeviceDescriptor,
  userDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import { recoverUserDeviceWithSeedPhrase } from "./deviceRecovery";
import type { Session } from "./sessionTypes";

const STOP = "stop after the committed state is captured";

/** Recovers into a one-device chain, stopping at the commit it captures. */
async function recoverWithDescriptor(
  name: string,
  descriptor: UserDeviceDescriptor,
) {
  const { close, execSql } = await createTestExecSql(name);
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x5d),
  );
  const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  const userId = "5d5d5d5d-5d5d-4d5d-8d5d-5d5d5d5d5d5d";
  const existing = generateUserDeviceKeys();
  const secret = createUserKeyEpochSecret();
  const genesis = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: existing.deviceId,
        descriptor: null,
        encapsulationPublicKey: existing.encapsulationKeyPair.publicKey,
        label: null,
        signingPublicKey: existing.signingKeyPair.signingPublicKey,
      },
    ],
    identity: {
      rootRecoveryPublicKey: derived.encapsulationKeyPair.publicKey,
      rootSigningPublicKey: derived.signingKeyPair.signingPublicKey,
      userId,
    },
    keyEpochSecrets: [secret],
    progress: null,
    removeDeviceIds: [],
    signedAt: "2026-12-05T06:00:00.000Z",
    signer: {
      kind: "root",
      signingPrivateKey: derived.signingKeyPair.signingPrivateKey,
    },
  });
  const cp = userDeviceStateCheckpoint(genesis.progress);
  const head = { stateHash: cp.stateHash, userId, version: cp.version };
  const calls: string[] = [];
  const committed: Array<typeof genesis.bundle> = [];
  const api = {
    authenticate: async () => {
      calls.push("authenticate");
      return {
        authenticated: true,
        isRoot: false,
        organizationId: "org-1",
        rootContainerId: "root-1",
        token: "recovery-token",
        userId,
        wsTicket: "ws-1",
      };
    },
    commitUserDeviceStateResult: async (bundle: typeof genesis.bundle) => {
      committed.push(bundle);
      throw new Error(STOP);
    },
    getUserDeviceChainResult: async () => ({
      data: { head, links: [genesis.bundle.link] },
      ok: true as const,
      status: 200,
    }),
    getUserDeviceKeysResult: async () => ({
      data: {
        head,
        keyEnvelopes: genesis.bundle.keyEnvelopes,
        sealedUserKeyring: genesis.bundle.sealedUserKeyring,
      },
      ok: true as const,
      status: 200,
    }),
    logout: async () => ({ message: "ok" }),
    setAuthToken: () => undefined,
  } as unknown as ApiClient;
  const empty = {
    encapsulationKeyPair: null,
    rootIdentity: null,
    seedPhrase: null,
    signingFingerprint: null,
    signingKeyPair: null,
  };
  const run = recoverUserDeviceWithSeedPhrase(
    {
      api,
      commitAuthenticatedSession: async () => undefined,
      database: { execSql, id: "db-1", status: "ready" },
      identity: { snapshot: empty },
      identityTrustDomain: "https://api.example.test",
      pinLocalUserIdentity: async () => undefined,
      reportSecurityIncident: async () => undefined,
      session: () =>
        ({
          authToken: null,
          organizationId: null,
          userId: null,
        }) as unknown as Session,
    },
    seedPhrase,
    { descriptor },
  );
  try {
    return {
      calls,
      committed,
      existing,
      outcome: await run.catch((error: unknown) =>
        error instanceof Error && error.message === STOP ? "stopped" : error,
      ),
      secret,
      userId,
    };
  } finally {
    close();
  }
}

test("recovery seals its descriptor trimmed into the new device entry", async () => {
  const result = await recoverWithDescriptor("recovery-descriptor", {
    os: "  macOS 15  ",
    platform: "desktop",
  });
  expect(result.outcome).toBe("stopped");
  const added = result.committed[0]?.link.state.devices.find(
    (device) => device.deviceId !== result.existing.deviceId,
  );
  if (!added?.encryptedDescriptor) throw new Error("expected a descriptor");
  expect(
    await openUserDeviceDescriptor({
      deviceId: added.deviceId,
      encryptedDescriptor: added.encryptedDescriptor,
      secret: result.secret,
      userId: result.userId,
    }),
  ).toEqual({ os: "macOS 15", platform: "desktop" });
});

test("recovery refuses a descriptor it cannot seal before signing in", async () => {
  const result = await recoverWithDescriptor("recovery-descriptor-invalid", {
    os: "x".repeat(65),
    platform: "web",
  });
  expect(result.outcome).toMatchObject({
    reason: "Device operating system must be at most 64 UTF-8 bytes.",
    status: "unavailable",
  });
  expect(result.calls).toEqual([]);
  expect(result.committed).toEqual([]);
});
