import {
  type AuthoredUserDeviceState,
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  type EncapsulationKeyPair,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  KeyingVerificationError,
  type ReferencedUserDeviceHead,
  referencedUserDeviceHeadFromProgress,
  resolveUserDeviceSigner,
  type SigningKeyPair,
  toFingerprint,
  USER_DEVICE_STATE_SUITE,
  type UserDeviceChainProgress,
  type UserDeviceKeys,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  type DeviceSignerResolver,
  resolveUserEncryptionTargetFromProgress,
  type TrustedUserIdentityResolver,
  type UserDeviceChainResolver,
  type UserEncryptionKeyTarget,
} from "../../../src/data/trustedUserIdentity";

export const TEST_SYNTHETIC_USER_DEVICE_STATE_HASH = "0".repeat(64);

const LOWERCASE_UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface TestUserDeviceStateFixture {
  readonly authored: AuthoredUserDeviceState | null;
  readonly device: UserDeviceKeys;
  readonly encapsulationKeyPair: EncapsulationKeyPair;
  readonly epoch1Secret: Uint8Array;
  readonly progress: UserDeviceChainProgress;
  readonly referencedHead: ReferencedUserDeviceHead;
  readonly signingKeyPair: SigningKeyPair;
  readonly stateHash: string;
  readonly userEncryptionKey: UserEncryptionKeyTarget;
  readonly userEncryptionKeyPair: EncapsulationKeyPair;
  readonly userId: string;
}

async function synthesizeLegacyUserDeviceProgress(input: {
  readonly device: UserDeviceKeys;
  readonly encapsulationKeyPair: EncapsulationKeyPair;
  readonly signedAt: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly userEncryptionKeyPair: EncapsulationKeyPair;
  readonly userId: string;
}): Promise<UserDeviceChainProgress> {
  const [
    rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint,
    userEncryptionKeyFingerprint,
    deviceSigningKeyFingerprint,
    deviceEncapsulationKeyFingerprint,
  ] = await Promise.all([
    toFingerprint(input.signingKeyPair.signingPublicKey),
    toFingerprint(input.encapsulationKeyPair.publicKey),
    toFingerprint(input.userEncryptionKeyPair.publicKey),
    toFingerprint(input.device.signingKeyPair.signingPublicKey),
    toFingerprint(input.device.encapsulationKeyPair.publicKey),
  ]);
  const deviceEntry = {
    deviceId: input.device.deviceId,
    signingKeyFingerprint: deviceSigningKeyFingerprint,
    encapsulationKeyFingerprint: deviceEncapsulationKeyFingerprint,
    addedAt: input.signedAt,
    encryptedLabel: null,
    encryptedDescriptor: null,
  };
  return {
    userId: input.userId,
    rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint,
    head: {
      suite: USER_DEVICE_STATE_SUITE,
      userId: input.userId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      rootSigningKeyFingerprint,
      rootRecoveryKeyFingerprint,
      userEncryptionKeyFingerprint,
      devices: [deviceEntry],
      keyEnvelopesHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
      sealedUserKeyringHash: null,
      signedAt: input.signedAt,
      signerKind: "root",
      signerDeviceId: null,
      signerKeyFingerprint: rootSigningKeyFingerprint,
    },
    stateHashes: [TEST_SYNTHETIC_USER_DEVICE_STATE_HASH],
    devices: [
      {
        ...deviceEntry,
        signingPublicKey: bytesToBase64(
          input.device.signingKeyPair.signingPublicKey,
        ),
        encapsulationPublicKey: bytesToBase64(
          input.device.encapsulationKeyPair.publicKey,
        ),
        addedVersion: 1,
        removedVersion: null,
      },
    ],
    keyEpochs: [
      {
        keyEpoch: 1,
        openedVersion: 1,
        userEncryptionKeyFingerprint,
        userEncryptionPublicKey: bytesToBase64(
          input.userEncryptionKeyPair.publicKey,
        ),
      },
    ],
  };
}

/**
 * Authors a verified genesis UserDeviceState for a test user and returns
 * its derived epoch-1 user encryption key pair, target, and chain progress.
 */
export async function createTestUserDeviceState(input: {
  readonly userId: string;
  readonly signingKeyPair?: SigningKeyPair | undefined;
  readonly encapsulationKeyPair?: EncapsulationKeyPair | undefined;
  readonly signedAt?: string | undefined;
}): Promise<TestUserDeviceStateFixture> {
  const signingKeyPair =
    input.signingKeyPair ?? generateSigningSeedAndKeyPair();
  const encapsulationKeyPair =
    input.encapsulationKeyPair ?? generateKemSeedAndKeyPair();
  const device = generateUserDeviceKeys();
  const epoch1Secret = createUserKeyEpochSecret();
  const signedAt = input.signedAt ?? "2026-05-12T12:00:00.000Z";
  const userEncryptionKeyPair = deriveUserEncryptionKeyPair(epoch1Secret);
  if (!LOWERCASE_UUID_V4.test(input.userId)) {
    const progress = await synthesizeLegacyUserDeviceProgress({
      device,
      encapsulationKeyPair,
      signedAt,
      signingKeyPair,
      userEncryptionKeyPair,
      userId: input.userId,
    });
    return {
      authored: null,
      device,
      encapsulationKeyPair,
      epoch1Secret,
      progress,
      referencedHead: referencedUserDeviceHeadFromProgress(progress),
      signingKeyPair,
      stateHash: TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
      userEncryptionKey: resolveUserEncryptionTargetFromProgress(progress),
      userEncryptionKeyPair,
      userId: input.userId,
    };
  }
  const authored = await authorUserDeviceState({
    identity: {
      userId: input.userId,
      rootSigningPublicKey: signingKeyPair.signingPublicKey,
      rootRecoveryPublicKey: encapsulationKeyPair.publicKey,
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
    keyEpochSecrets: [epoch1Secret],
    signer: {
      kind: "root",
      signingPrivateKey: signingKeyPair.signingPrivateKey,
    },
    signedAt,
  });
  const userEncryptionKey = resolveUserEncryptionTargetFromProgress(
    authored.progress,
  );
  const stateHash = authored.progress.stateHashes[0];
  if (!stateHash) {
    throw new Error("Expected genesis user device state hash");
  }
  return {
    authored,
    device,
    encapsulationKeyPair,
    epoch1Secret,
    progress: authored.progress,
    referencedHead: referencedUserDeviceHeadFromProgress(authored.progress),
    signingKeyPair,
    stateHash,
    userEncryptionKey,
    userEncryptionKeyPair,
    userId: input.userId,
  };
}

/**
 * Creates a UserEncryptionKeyTarget directly from a userId and KEM public key
 * for unit tests that do not need a signed UserDeviceState chain.
 */
export async function createSyntheticUserEncryptionKeyTarget(input: {
  readonly userId: string;
  readonly publicKey: Uint8Array;
  readonly userDeviceStateHash?: string | undefined;
  readonly userKeyEpoch?: number | undefined;
}): Promise<UserEncryptionKeyTarget> {
  return {
    userId: input.userId,
    userDeviceStateHash:
      input.userDeviceStateHash ?? TEST_SYNTHETIC_USER_DEVICE_STATE_HASH,
    userKeyEpoch: input.userKeyEpoch ?? 1,
    keyFingerprint: await toFingerprint(input.publicKey),
    publicKey: input.publicKey,
  };
}

function createTestUserDeviceChainResolver(
  entries:
    | ReadonlyMap<string, UserDeviceChainProgress>
    | ReadonlyArray<{
        readonly userId: string;
        readonly progress: UserDeviceChainProgress;
      }>,
): UserDeviceChainResolver {
  const byUserId: ReadonlyMap<string, UserDeviceChainProgress> =
    entries instanceof Map
      ? entries
      : new Map(
          (
            entries as ReadonlyArray<{
              readonly userId: string;
              readonly progress: UserDeviceChainProgress;
            }>
          ).map((entry) => [entry.userId, entry.progress]),
        );
  return async (identity) => byUserId.get(identity.userId) ?? null;
}

function testDeviceSignerFromProgress(
  entries:
    | ReadonlyMap<string, UserDeviceChainProgress>
    | ReadonlyArray<{
        readonly userId: string;
        readonly progress: UserDeviceChainProgress;
      }>,
): DeviceSignerResolver {
  const byUserId: ReadonlyMap<string, UserDeviceChainProgress> =
    entries instanceof Map
      ? entries
      : new Map(
          (
            entries as ReadonlyArray<{
              readonly userId: string;
              readonly progress: UserDeviceChainProgress;
            }>
          ).map((entry) => [entry.userId, entry.progress]),
        );
  return async (identity, citation) => {
    const progress = byUserId.get(identity.userId);
    if (!progress) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `${identity.userId} has no device chain for the cited signer`,
      );
    }
    const signer = resolveUserDeviceSigner({ ...citation, progress });
    if (!signer.ok) throw signer.error;
    return signer.value.signingPublicKey;
  };
}

export function withTestUserDeviceChain(
  resolver: TrustedUserIdentityResolver,
  entries:
    | ReadonlyMap<string, UserDeviceChainProgress>
    | ReadonlyArray<{
        readonly userId: string;
        readonly progress: UserDeviceChainProgress;
      }>,
): TrustedUserIdentityResolver {
  const userDeviceChain = createTestUserDeviceChainResolver(entries);
  const deviceSigner =
    resolver.deviceSigner ?? testDeviceSignerFromProgress(entries);
  return Object.assign(async (userId: string) => resolver(userId), {
    ...(resolver.withPinnedIdentities
      ? { withPinnedIdentities: resolver.withPinnedIdentities }
      : {}),
    deviceSigner,
    userDeviceChain,
  });
}
