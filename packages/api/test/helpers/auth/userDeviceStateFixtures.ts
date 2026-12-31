import { type DatabaseSession, db } from "@tearleads/api-shared/postgres";
import { userDeviceStates } from "@tearleads/api-shared/schema";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  generateUserDeviceKeys,
  toFingerprint,
  type UserDeviceKeys,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import invariant from "invariant";

export interface SeededGenesisUserDeviceState {
  readonly device: UserDeviceKeys;
  readonly keyEpoch: number;
  readonly stateHash: string;
  readonly userEncryptionKem: ReturnType<typeof deriveUserEncryptionKeyPair>;
  readonly userEncryptionKeyFingerprint: string;
  readonly userKeyEpochSecret: Uint8Array;
}

/**
 * Inserts a genuine signed genesis `user_device_states` row for tests that
 * insert bare rows into `users` without going through `POST /auth/register`.
 */
export async function seedGenesisUserDeviceState(
  input: {
    readonly device?: UserDeviceKeys | undefined;
    readonly encapsulationPublicKey: Uint8Array;
    readonly signingPrivateKey: Uint8Array;
    readonly signingPublicKey: Uint8Array;
    readonly userId: string;
    readonly userKeyEpochSecret?: Uint8Array | undefined;
  },
  executor: DatabaseSession = db,
): Promise<SeededGenesisUserDeviceState> {
  const device = input.device ?? generateUserDeviceKeys();
  const userKeyEpochSecret =
    input.userKeyEpochSecret ?? createUserKeyEpochSecret();
  const userEncryptionKem = deriveUserEncryptionKeyPair(userKeyEpochSecret);
  const authored = await authorUserDeviceState({
    identity: {
      userId: input.userId,
      rootSigningPublicKey: input.signingPublicKey,
      rootRecoveryPublicKey: input.encapsulationPublicKey,
    },
    progress: null,
    addDevices: [
      {
        deviceId: device.deviceId,
        signingPublicKey: device.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        label: null,
        descriptor: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets: [userKeyEpochSecret],
    signer: {
      kind: "root",
      signingPrivateKey: input.signingPrivateKey,
    },
    signedAt: new Date("2026-04-07T00:00:00.000Z").toISOString(),
  });
  const stateHash = authored.progress.stateHashes[0];
  invariant(stateHash, "expected genesis user device state hash");
  const userEncryptionKeyFingerprint = await toFingerprint(
    userEncryptionKem.publicKey,
  );

  await executor.insert(userDeviceStates).values({
    userId: input.userId,
    version: authored.bundle.link.state.version,
    stateHash,
    prevStateHash: null,
    keyEpoch: authored.bundle.link.state.keyEpoch,
    userEncryptionKeyFingerprint,
    userEncryptionPublicKey: bytesToBase64(userEncryptionKem.publicKey),
    state: authored.bundle.link.state,
    keyEnvelopes: authored.bundle.keyEnvelopes,
    sealedUserKeyring: authored.bundle.sealedUserKeyring,
  });

  return {
    device,
    keyEpoch: authored.bundle.link.state.keyEpoch,
    stateHash,
    userEncryptionKem,
    userEncryptionKeyFingerprint,
    userKeyEpochSecret,
  };
}
