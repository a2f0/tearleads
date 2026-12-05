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
import type { TestExecSql, TestUser } from "@tearleads/test-utils";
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

/**
 * Seeds a client SQLite `user_device_enrollments` row for an API test that
 * authenticates a `Tearleads` SDK via `setContext` instead of `session.login`.
 */
export async function seedSdkUserDeviceEnrollment(
  execSql: TestExecSql,
  user: TestUser,
  identityTrustDomain: string,
): Promise<void> {
  await execSql(
    `CREATE TABLE IF NOT EXISTS user_device_enrollments (
      identity_trust_domain TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL,
      device_id TEXT NOT NULL,
      signing_public_key TEXT NOT NULL,
      signing_private_key TEXT NOT NULL,
      encapsulation_public_key TEXT NOT NULL,
      encapsulation_secret_key TEXT NOT NULL,
      key_epoch_secrets TEXT NOT NULL,
      chain_version INTEGER NOT NULL,
      chain_state_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (identity_trust_domain, user_id)
    )`,
  );
  await execSql(
    `INSERT OR REPLACE INTO user_device_enrollments (
      identity_trust_domain,
      user_id,
      status,
      device_id,
      signing_public_key,
      signing_private_key,
      encapsulation_public_key,
      encapsulation_secret_key,
      key_epoch_secrets,
      chain_version,
      chain_state_hash,
      updated_at
    ) VALUES (?, ?, 'enrolled', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [
      identityTrustDomain,
      user.userId,
      user.device.deviceId,
      bytesToBase64(user.device.signingKeyPair.signingPublicKey),
      bytesToBase64(user.device.signingKeyPair.signingPrivateKey),
      bytesToBase64(user.device.encapsulationKeyPair.publicKey),
      bytesToBase64(user.device.encapsulationKeyPair.secretKey),
      JSON.stringify([bytesToBase64(user.userKeyEpochSecret)]),
      user.userDeviceStateHash,
      new Date("2026-04-07T00:00:00.000Z").toISOString(),
    ],
  );
}
