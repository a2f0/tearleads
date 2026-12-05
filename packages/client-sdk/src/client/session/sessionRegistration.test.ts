import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  toFingerprint,
} from "@tearleads/crypto";
import { createRuntimeIdentityResolution } from "../runtime/runtimeIdentityResolution";
import { adoptEnrolledUserEncryptionKeys } from "./sessionRegistration";
import type { SessionDependencies } from "./sessionTypes";

async function createSeedFixture() {
  const userId = crypto.randomUUID();
  const rootSigning = generateSigningSeedAndKeyPair();
  const rootRecovery = generateKemSeedAndKeyPair();
  const device = generateUserDeviceKeys();
  const epoch1 = createUserKeyEpochSecret();
  const authored = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: device.deviceId,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: "Laptop",
        signingPublicKey: device.signingKeyPair.signingPublicKey,
      },
    ],
    identity: {
      rootRecoveryPublicKey: rootRecovery.publicKey,
      rootSigningPublicKey: rootSigning.signingPublicKey,
      userId,
    },
    keyEpochSecrets: [epoch1],
    progress: null,
    removeDeviceIds: [],
    signedAt: "2026-10-01T00:00:00.000Z",
    signer: { kind: "root", signingPrivateKey: rootSigning.signingPrivateKey },
  });
  const rootFingerprint = await toFingerprint(rootSigning.signingPublicKey);
  const encapsulationKeyFingerprint = await toFingerprint(
    rootRecovery.publicKey,
  );
  const deviceFingerprint = await toFingerprint(
    device.signingKeyPair.signingPublicKey,
  );
  const stateHash = authored.progress.stateHashes[0];
  if (!stateHash) throw new Error("expected genesis state hash");
  return {
    authored,
    device,
    deviceFingerprint,
    encapsulationKeyFingerprint,
    epoch1,
    rootFingerprint,
    rootRecovery,
    rootSigning,
    stateHash,
    userId,
  };
}

test("adoptEnrolledUserEncryptionKeys wires real createRuntimeIdentityResolution with zero network chain reads and isolates errors", async () => {
  const f = await createSeedFixture();
  const identityTrustDomain = "https://api.example.test";
  let chainFetches = 0;
  const mockApi = {
    evictUserIdentity: () => undefined,
    getUserDeviceChainResult: async () => {
      chainFetches += 1;
      return { ok: true as const, data: { head: null, links: [] } };
    },
    getUserIdentity: async () => null,
    getUserIdentityRequestFailure: () => null,
  } as unknown as ApiClient;

  const { resolveTrustedUserIdentity, seedUserDeviceChain } =
    createRuntimeIdentityResolution(
      {
        api: mockApi,
        identity: {
          encapsulationKeyPair: f.rootRecovery,
          signingFingerprint: f.rootFingerprint,
          signingKeyPair: f.rootSigning,
        },
        identityTrustDomain,
        reportSecurityIncident: async () => undefined,
        session: { organizationId: null, userId: f.userId },
      },
      () => null,
      () => 0,
    );

  const loggedErrors: unknown[] = [];
  const baseDeps = {
    database: { id: "db-1" },
    deviceKeys: {
      adopt: () => undefined,
      adoptUserEncryptionKeys: () => undefined,
    },
    logError: (_msg: string | Error, cause?: unknown) =>
      loggedErrors.push(cause),
    onUserDeviceChainSeeded: seedUserDeviceChain,
  } as unknown as SessionDependencies;

  // 1. Real seed populates createRuntimeIdentityResolution so deviceSigner resolves with 0 HTTP reads and 0 logError calls.
  adoptEnrolledUserEncryptionKeys(
    baseDeps,
    {
      encapsulationKeyFingerprint: f.encapsulationKeyFingerprint,
      keyEpochSecrets: [f.epoch1],
      progress: f.authored.progress,
      userId: f.userId,
    },
    f.rootFingerprint,
    {
      encapsulationPublicKey: f.rootRecovery.publicKey,
      signingPublicKey: f.rootSigning.signingPublicKey,
    },
  );
  expect(loggedErrors).toHaveLength(0);
  const resolvedDeviceKey = await resolveTrustedUserIdentity.deviceSigner?.(
    {
      encapsulationKeyFingerprint: f.encapsulationKeyFingerprint,
      encapsulationPublicKey: f.rootRecovery.publicKey,
      identityTrustDomain,
      signingKeyFingerprint: f.rootFingerprint,
      signingPublicKey: f.rootSigning.signingPublicKey,
      userId: f.userId,
    },
    {
      deviceId: f.device.deviceId,
      signingKeyFingerprint: f.deviceFingerprint,
      stateHash: f.stateHash,
    },
  );
  expect(resolvedDeviceKey).toEqual(f.device.signingKeyPair.signingPublicKey);
  expect(chainFetches).toBe(0);

  // 2. Null rootFingerprint skips seeding cleanly.
  let calledWithNullRoot = 0;
  adoptEnrolledUserEncryptionKeys(
    {
      ...baseDeps,
      onUserDeviceChainSeeded: () => {
        calledWithNullRoot += 1;
      },
    },
    {
      encapsulationKeyFingerprint: f.encapsulationKeyFingerprint,
      keyEpochSecrets: [f.epoch1],
      progress: f.authored.progress,
      userId: f.userId,
    },
    null,
    {
      encapsulationPublicKey: f.rootRecovery.publicKey,
      signingPublicKey: f.rootSigning.signingPublicKey,
    },
  );
  expect(calledWithNullRoot).toBe(0);

  // 3. Null identityTrustDomain makes seedUserDeviceChain a safe no-op.
  const untrusted = createRuntimeIdentityResolution(
    {
      api: mockApi,
      identity: {
        encapsulationKeyPair: f.rootRecovery,
        signingFingerprint: f.rootFingerprint,
        signingKeyPair: f.rootSigning,
      },
      identityTrustDomain: null,
      reportSecurityIncident: async () => undefined,
      session: { organizationId: null, userId: f.userId },
    },
    () => null,
    () => 0,
  );
  expect(() =>
    untrusted.seedUserDeviceChain({
      encapsulationKeyFingerprint: f.encapsulationKeyFingerprint,
      encapsulationPublicKey: f.rootRecovery.publicKey,
      progress: f.authored.progress,
      signingFingerprint: f.rootFingerprint,
      signingPublicKey: f.rootSigning.signingPublicKey,
      userId: f.userId,
    }),
  ).not.toThrow();

  // 4. An error thrown by onUserDeviceChainSeeded is logged, never failing committed registration.
  adoptEnrolledUserEncryptionKeys(
    {
      ...baseDeps,
      onUserDeviceChainSeeded: () => {
        throw new Error("equivocation");
      },
    },
    {
      encapsulationKeyFingerprint: f.encapsulationKeyFingerprint,
      keyEpochSecrets: [f.epoch1],
      progress: f.authored.progress,
      userId: f.userId,
    },
    f.rootFingerprint,
    {
      encapsulationPublicKey: f.rootRecovery.publicKey,
      signingPublicKey: f.rootSigning.signingPublicKey,
    },
  );
  expect(loggedErrors).toHaveLength(1);
});
