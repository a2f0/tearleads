import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
} from "../../identity/identitySeedPhrase";
import {
  generateUserDeviceKeys,
  type UserDeviceKeys,
} from "../../identity/userDeviceKeys";
import { KeyingVerificationError } from "../core/verificationError";
import { signDevicePairingRequest } from "./devicePairing";
import type { UserDeviceDescriptor } from "./userDeviceDescriptor";
import {
  type AuthoredUserDeviceState,
  authorUserDeviceState,
  type UserDeviceStateAuthor,
} from "./userDeviceStateAuthoring";
import type {
  UserDeviceChainProgress,
  UserDeviceStateBundle,
  UserRootIdentity,
} from "./userDeviceStateTypes";
import { createUserKeyEpochSecret } from "./userKeyEpoch";

/** For tests that sign a state by hand, as a misbehaving device would. */
export { signUserDeviceState } from "./userDeviceState";

/** A user's cold root: the pair the recovery phrase derives. */
export function createUserRoot(userId: string = crypto.randomUUID()) {
  const { encapsulationKeyPair, signingKeyPair } =
    generateIdentityKeyPairsFromSeedPhrase(createIdentitySeedPhrase());
  const identity: UserRootIdentity = {
    userId,
    rootSigningPublicKey: signingKeyPair.signingPublicKey,
    rootRecoveryPublicKey: encapsulationKeyPair.publicKey,
  };
  return {
    identity,
    rootRecoveryKeyPair: encapsulationKeyPair,
    rootSigningKeyPair: signingKeyPair,
  };
}

export type UserRootFixture = ReturnType<typeof createUserRoot>;

export interface UserDeviceChainChange {
  readonly add?: readonly UserDeviceKeys[];
  readonly remove?: readonly UserDeviceKeys[];
  /** Opens a new key epoch; a removal sets it unless given as false. */
  readonly rotate?: boolean;
  /** The signing device; the root identity signs when omitted. */
  readonly signer?: UserDeviceKeys;
}

/**
 * A user's device chain under test. `apply` authors each next state the way a
 * device or the root would, and keeps what a real holder keeps: the verified
 * progress, the key epoch secrets, and the bundles a server would store.
 */
/** The descriptor the fixture seals for the first device each state adds. */
export const FIXTURE_DEVICE_DESCRIPTOR: UserDeviceDescriptor = {
  platform: "desktop",
  os: "macOS 15.2",
};

export class UserDeviceChainFixture {
  readonly identity: UserRootIdentity;

  /** `root` defaults to a fresh one; pass a registered user's to act as them. */
  constructor(readonly root: UserRootFixture = createUserRoot()) {
    this.identity = root.identity;
  }

  readonly secrets: Uint8Array[] = [createUserKeyEpochSecret()];
  readonly bundles: UserDeviceStateBundle[] = [];
  progress: UserDeviceChainProgress | null = null;
  /** Whether the first device each state adds gets a display name and descriptor. */
  labels = true;
  #clock = Date.UTC(2026, 0, 1);

  static async start(
    ...devices: readonly UserDeviceKeys[]
  ): Promise<UserDeviceChainFixture> {
    const fixture = new UserDeviceChainFixture();
    await fixture.apply({ add: devices });
    return fixture;
  }

  get verified(): UserDeviceChainProgress {
    if (!this.progress) throw new Error("The chain has no genesis yet");
    return this.progress;
  }

  get links() {
    return this.bundles.map((bundle) => bundle.link);
  }

  nextSignedAt(): string {
    this.#clock += 1000;
    return new Date(this.#clock).toISOString();
  }

  signerFor(device: UserDeviceKeys | undefined): UserDeviceStateAuthor {
    return device
      ? {
          kind: "device",
          deviceId: device.deviceId,
          signingPrivateKey: device.signingKeyPair.signingPrivateKey,
        }
      : {
          kind: "root",
          signingPrivateKey: this.root.rootSigningKeyPair.signingPrivateKey,
        };
  }

  /** Authors without recording, for states a test expects to be refused. */
  author(
    change: UserDeviceChainChange,
    keyEpochSecrets: readonly Uint8Array[] = this.secrets,
  ): Promise<AuthoredUserDeviceState> {
    return authorUserDeviceState({
      identity: this.identity,
      progress: this.progress,
      addDevices: (change.add ?? []).map((device, index) => ({
        deviceId: device.deviceId,
        signingPublicKey: device.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        label:
          this.labels && index === 0
            ? `device ${device.deviceId.slice(0, 8)}`
            : null,
        descriptor:
          this.labels && index === 0 ? FIXTURE_DEVICE_DESCRIPTOR : null,
      })),
      removeDeviceIds: (change.remove ?? []).map((device) => device.deviceId),
      keyEpochSecrets,
      signer: this.signerFor(change.signer),
      signedAt: this.nextSignedAt(),
    });
  }

  async apply(change: UserDeviceChainChange): Promise<AuthoredUserDeviceState> {
    const rotate = change.rotate ?? (change.remove ?? []).length > 0;
    const secrets = rotate
      ? [...this.secrets, createUserKeyEpochSecret()]
      : this.secrets;
    const authored = await this.author(change, secrets);
    if (rotate) this.secrets.push(secrets.at(-1) ?? new Uint8Array());
    this.progress = authored.progress;
    this.bundles.push(authored.bundle);
    return authored;
  }
}

export function createUserDevices(count: number): UserDeviceKeys[] {
  return Array.from({ length: count }, generateUserDeviceKeys);
}

/** The refusal code of a rejected promise, `accepted`, or `other`. */
export async function refusalCodeOf(
  promise: Promise<unknown>,
): Promise<string> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  if (error instanceof KeyingVerificationError) return error.code;
  return error === null ? "accepted" : "other";
}

export function flipLastBase64Byte(value: string): string {
  const bytes = base64ToBytes(value);
  bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
  return bytesToBase64(bytes);
}

/** Two devices from genesis, then a rotation the laptop signed. */
export async function createRotatedUserDeviceChain() {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop, phone);
  const previous = chain.verified;
  const rotated = await chain.apply({ rotate: true, signer: laptop });
  return { chain, laptop, phone, previous, rotated };
}

/** What a new device sends to be paired, signed by itself. */
export function signedDevicePairingFields(device: UserDeviceKeys) {
  const signingPublicKey = device.signingKeyPair.signingPublicKey;
  const encapsulationPublicKey = device.encapsulationKeyPair.publicKey;
  return {
    deviceId: device.deviceId,
    encapsulationPublicKey: bytesToBase64(encapsulationPublicKey),
    selfSignature: signDevicePairingRequest({
      deviceId: device.deviceId,
      encapsulationPublicKey,
      signingPrivateKey: device.signingKeyPair.signingPrivateKey,
      signingPublicKey,
    }),
    signingPublicKey: bytesToBase64(signingPublicKey),
  };
}
