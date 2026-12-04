import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  toFingerprint,
} from "@tearleads/crypto";
import { adoptEnrolledUserEncryptionKeys } from "./sessionRegistration";
import type { SessionDependencies } from "./sessionTypes";

test("adoptEnrolledUserEncryptionKeys forwards seeded chain progress and isolates seed errors", async () => {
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

  const seeded: unknown[] = [];
  const loggedErrors: unknown[] = [];
  const baseDeps = {
    database: { id: "db-1" },
    deviceKeys: {
      adopt: () => undefined,
      adoptUserEncryptionKeys: () => undefined,
    },
    logError: (_msg: string | Error, cause?: unknown) =>
      loggedErrors.push(cause),
    onUserDeviceChainSeeded: (input: unknown) => seeded.push(input),
  } as unknown as SessionDependencies;

  adoptEnrolledUserEncryptionKeys(
    baseDeps,
    {
      encapsulationKeyFingerprint,
      keyEpochSecrets: [epoch1],
      progress: authored.progress,
      userId,
    },
    rootFingerprint,
    {
      encapsulationPublicKey: rootRecovery.publicKey,
      signingPublicKey: rootSigning.signingPublicKey,
    },
  );
  expect(seeded).toHaveLength(1);
  expect(loggedErrors).toHaveLength(0);

  // An error thrown by onUserDeviceChainSeeded is logged, never failing committed registration.
  adoptEnrolledUserEncryptionKeys(
    {
      ...baseDeps,
      onUserDeviceChainSeeded: () => {
        throw new Error("equivocation");
      },
    },
    {
      encapsulationKeyFingerprint,
      keyEpochSecrets: [epoch1],
      progress: authored.progress,
      userId,
    },
    rootFingerprint,
    {
      encapsulationPublicKey: rootRecovery.publicKey,
      signingPublicKey: rootSigning.signingPublicKey,
    },
  );
  expect(loggedErrors).toHaveLength(1);
});
