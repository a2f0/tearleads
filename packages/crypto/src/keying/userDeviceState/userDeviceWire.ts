import type { UserDeviceStateServiceClient } from "@tearleads/core";
import { base64ToBytes } from "@tearleads/encoding";
import {
  base64Length,
  MAX_USER_DEVICE_DESCRIPTOR_BYTES,
  MAX_USER_DEVICE_LABEL_BYTES,
  MAX_USER_DEVICES,
  MAX_USER_KEY_EPOCH,
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
  SEALED_USER_DEVICE_FIELD_OVERHEAD_BYTES,
  sealedUserKeyringBytes,
  USER_KEY_EPOCH_SECRET_BYTES,
} from "@tearleads/validators/util";
import { ML_KEM1024_CIPHERTEXT_BYTES } from "../../encapsulation/generateKeyPair";
import { AES_GCM_TAG_BYTES } from "../../primitives/symmetric";
import {
  type ArtifactJson,
  encodeArtifactJson,
  type KeyingArtifactBound,
} from "../core/artifactJson";
import { outcomeValue } from "../core/coreKeying";
import { throwVerification } from "../core/shared";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import {
  type SealedUserKeyring,
  type UnsignedUserDeviceState,
  USER_DEVICE_STATE_SUITE,
  USER_KEYRING_SEAL_SUITE,
  type UserDeviceChainProgress,
  type UserKeyEnvelope,
} from "./userDeviceStateTypes";

/*
 * How user device states and chains cross into `@tearleads/core`.
 *
 * An untrusted state or link crosses as an artifact, within the bound below.
 * A chain a caller holds as verified is trusted evidence: it crosses as typed
 * fields, without the public keys it holds. Whoever restores a chain vouches
 * for it, so a chain that is not what its type says is a fault and not a
 * refusal.
 */

type Client = UserDeviceStateServiceClient;
type ValueOf<Outcome> = Outcome extends {
  readonly case: "value";
  readonly value: infer Value;
}
  ? Value
  : never;

/** A state in canonical form, as the core answers with one. */
export type UserDeviceStateValue = NonNullable<
  ValueOf<ReturnType<Client["normalizeUserDeviceState"]>["outcome"]>["state"]
>;
/** The envelopes and keyring a state commits to, as the core answers. */
export type UserDeviceHeadArtifactsValue = ValueOf<
  ReturnType<Client["verifyUserDeviceHeadArtifacts"]>["outcome"]
>;
/** What the links of one request add to the chain they were read against. */
export type UserDeviceChainAdvance = ValueOf<
  ReturnType<Client["verifyUserDeviceChain"]>["outcome"]
>;

/** JSON's cost of a property beyond its value: its name and punctuation. */
const PROPERTY_LENGTH = 40;
/** The longest a sealed label or descriptor is in base64. */
const SEALED_FIELD_LENGTH = base64Length(
  SEALED_USER_DEVICE_FIELD_OVERHEAD_BYTES +
    Math.max(MAX_USER_DEVICE_LABEL_BYTES, MAX_USER_DEVICE_DESCRIPTOR_BYTES),
);
/** The longest scalar a state holds beside its signature: a hash or an id. */
const SCALAR_LENGTH = 64;
const STATE_LENGTH =
  16 * (PROPERTY_LENGTH + SCALAR_LENGTH) +
  base64Length(ML_DSA87_SIGNATURE_BYTES) +
  MAX_USER_DEVICES *
    (4 * (PROPERTY_LENGTH + SCALAR_LENGTH) +
      2 * (PROPERTY_LENGTH + SEALED_FIELD_LENGTH));
const LINK_LENGTH =
  STATE_LENGTH +
  3 * PROPERTY_LENGTH +
  base64Length(ML_KEM1024_PUBLIC_KEY_BYTES) +
  MAX_USER_DEVICES *
    (3 * PROPERTY_LENGTH +
      SCALAR_LENGTH +
      base64Length(ML_DSA87_PUBLIC_KEY_BYTES) +
      base64Length(ML_KEM1024_PUBLIC_KEY_BYTES));

function bound(label: string, maxLength: number): KeyingArtifactBound {
  return {
    maxLength,
    refuseOversize: () =>
      throwVerification(
        "invalid_shape",
        `${label} is larger than a keying request carries`,
      ),
  };
}

/** The longest a state with `MAX_USER_DEVICES` devices is, signed or not. */
export const USER_DEVICE_STATE_BOUND = bound("user device state", STATE_LENGTH);
/** The longest an envelope set is: one for each device, and recovery's. */
export const USER_KEY_ENVELOPES_BOUND = bound(
  "user key envelopes",
  (MAX_USER_DEVICES + 1) *
    (5 * PROPERTY_LENGTH +
      2 * SCALAR_LENGTH +
      base64Length(ML_KEM1024_CIPHERTEXT_BYTES) +
      base64Length(USER_KEY_EPOCH_SECRET_BYTES + AES_GCM_TAG_BYTES)),
);
/** The longest a keyring is: one sealed under the last key epoch. */
export const SEALED_USER_KEYRING_BOUND = bound(
  "sealed user keyring",
  7 * (PROPERTY_LENGTH + SCALAR_LENGTH) +
    base64Length(sealedUserKeyringBytes(MAX_USER_KEY_EPOCH)),
);
/** The longest a link is whose state adds `MAX_USER_DEVICES` devices. */
export const USER_DEVICE_STATE_LINK_BOUND = bound(
  "user device state link",
  LINK_LENGTH,
);

function fault(what: string): never {
  throw new Error(`a verified user device chain holds ${what}`);
}

/**
 * A string a caller vouches for, which a Protobuf string can hold whole: one
 * with a lone surrogate would cross as another string.
 */
export function trustedText(value: unknown, holder: string): string {
  if (typeof value !== "string" || !value.isWellFormed()) {
    throw new Error(`${holder} holds a value that is not text`);
  }
  return value;
}

function text(value: unknown, what: string): string {
  return typeof value === "string" && value.isWellFormed()
    ? value
    : fault(`${what} that is not text`);
}

function count(value: unknown, what: string): number {
  return typeof value === "number" ? value : fault(`${what} that is no number`);
}

function nullableText(value: unknown, what: string): string | undefined {
  return value === null ? undefined : text(value, what);
}

/** The state the core answered with, as this package holds one. */
export function userDeviceStateFromValue(
  value: UserDeviceStateValue | undefined,
): UnsignedUserDeviceState {
  if (
    !value ||
    (value.signerKind !== "device" && value.signerKind !== "root")
  ) {
    throw new Error("@tearleads/core answered without a user device state");
  }
  return {
    suite: USER_DEVICE_STATE_SUITE,
    userId: value.userId,
    version: value.version,
    prevStateHash: value.prevStateHash ?? null,
    keyEpoch: value.keyEpoch,
    rootSigningKeyFingerprint: value.rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint: value.rootRecoveryKeyFingerprint,
    userEncryptionKeyFingerprint: value.userEncryptionKeyFingerprint,
    devices: value.devices.map((device) => ({
      deviceId: device.deviceId,
      signingKeyFingerprint: device.signingKeyFingerprint,
      encapsulationKeyFingerprint: device.encapsulationKeyFingerprint,
      addedAt: device.addedAt,
      encryptedLabel: device.encryptedLabel ?? null,
      encryptedDescriptor: device.encryptedDescriptor ?? null,
    })),
    keyEnvelopesHash: value.keyEnvelopesHash,
    sealedUserKeyringHash: value.sealedUserKeyringHash ?? null,
    signedAt: value.signedAt,
    signerKind: value.signerKind,
    signerDeviceId: value.signerDeviceId ?? null,
    signerKeyFingerprint: value.signerKeyFingerprint,
  };
}

/** What a state and a chain both hold of a device. */
function trustedDevice(
  device: Pick<
    UnsignedUserDeviceState["devices"][number],
    | "deviceId"
    | "signingKeyFingerprint"
    | "encapsulationKeyFingerprint"
    | "addedAt"
  >,
  what: string,
) {
  return {
    deviceId: text(device.deviceId, what),
    signingKeyFingerprint: text(device.signingKeyFingerprint, what),
    encapsulationKeyFingerprint: text(device.encapsulationKeyFingerprint, what),
    addedAt: text(device.addedAt, what),
  };
}

/** A state a caller holds in canonical form, as trusted evidence. */
export function trustedUserDeviceState(state: UnsignedUserDeviceState) {
  const what = "a state field";
  return {
    userId: text(state.userId, what),
    version: count(state.version, what),
    prevStateHash: nullableText(state.prevStateHash, what),
    keyEpoch: count(state.keyEpoch, what),
    rootSigningKeyFingerprint: text(state.rootSigningKeyFingerprint, what),
    rootRecoveryKeyFingerprint: text(state.rootRecoveryKeyFingerprint, what),
    userEncryptionKeyFingerprint: text(
      state.userEncryptionKeyFingerprint,
      what,
    ),
    devices: state.devices.map((device) => ({
      ...trustedDevice(device, what),
      encryptedLabel: nullableText(device.encryptedLabel, what),
      encryptedDescriptor: nullableText(device.encryptedDescriptor, what),
    })),
    keyEnvelopesHash: text(state.keyEnvelopesHash, what),
    sealedUserKeyringHash: nullableText(state.sealedUserKeyringHash, what),
    signedAt: text(state.signedAt, what),
    signerKind: text(state.signerKind, what),
    signerDeviceId: nullableText(state.signerDeviceId, what),
    signerKeyFingerprint: text(state.signerKeyFingerprint, what),
  };
}

/** What the core answers for the one artifact `value` of the head `state`. */
export function verifiedHeadArtifact(
  state: UnsignedUserDeviceState,
  field: "keyEnvelopes" | "sealedUserKeyring",
  value: unknown,
  bound: KeyingArtifactBound,
): UserDeviceHeadArtifactsValue {
  const head = trustedUserDeviceState(state);
  const artifact = encodeArtifactJson(value, bound);
  const { outcome } = userDeviceStateClient.verifyUserDeviceHeadArtifacts(
    field === "keyEnvelopes"
      ? { head, keyEnvelopes: artifact }
      : { head, sealedUserKeyring: artifact },
  );
  return outcomeValue(outcome);
}

type SigningKey =
  | { readonly case: "signingPublicKey"; readonly value: Uint8Array }
  | { readonly case: "signingPublicKeyError"; readonly value: string }
  | { readonly case: undefined };

/**
 * The key a chain holds for a device, as the verifier reads it when that
 * device signs: its bytes, or what decoding it threw.
 */
function heldSigningKey(signingPublicKey: string | null): SigningKey {
  if (signingPublicKey === null) return { case: undefined };
  try {
    return { case: "signingPublicKey", value: base64ToBytes(signingPublicKey) };
  } catch (error) {
    return {
      case: "signingPublicKeyError",
      value: (error instanceof Error
        ? error.message
        : String(error)
      ).toWellFormed(),
    };
  }
}

/**
 * A verified chain as the core's rules read it. With `signers`, each device
 * that may sign a next state carries its signing key: a device the chain
 * holds active, read where the verifier finds a signer, at the first device
 * of its id.
 */
export function trustedUserDeviceChain(
  progress: UserDeviceChainProgress,
  signers: boolean,
) {
  const what = "a field";
  const active = new Set(
    progress.devices
      .filter((device) => device.removedVersion === null)
      .map((device) => device.deviceId),
  );
  const seen = new Set<string>();
  const headStateHash = progress.stateHashes.at(-1);
  return {
    userId: text(progress.userId, what),
    rootSigningKeyFingerprint: text(progress.rootSigningKeyFingerprint, what),
    rootRecoveryKeyFingerprint: text(progress.rootRecoveryKeyFingerprint, what),
    headVersion: count(progress.head.version, what),
    headKeyEpoch: count(progress.head.keyEpoch, what),
    headUserEncryptionKeyFingerprint: text(
      progress.head.userEncryptionKeyFingerprint,
      what,
    ),
    headStateHash:
      headStateHash === undefined ? undefined : text(headStateHash, what),
    devices: progress.devices.map((device) => {
      const first = !seen.has(device.deviceId);
      seen.add(device.deviceId);
      return {
        ...trustedDevice(device, what),
        active: device.removedVersion === null,
        signingKey: heldSigningKey(
          signers && first && active.has(device.deviceId)
            ? device.signingPublicKey
            : null,
        ),
      };
    }),
    keyEpochFingerprints: progress.keyEpochs.map((epoch) =>
      text(epoch.userEncryptionKeyFingerprint, what),
    ),
  };
}

type EnvelopeValue = UserDeviceHeadArtifactsValue["keyEnvelopes"][number];
type KeyringValue = NonNullable<
  UserDeviceHeadArtifactsValue["sealedUserKeyring"]
>;

/** The envelopes the core answered with, as this package holds them. */
export function userKeyEnvelopesFromValue(
  values: readonly EnvelopeValue[],
): UserKeyEnvelope[] {
  return values.map((envelope) => ({
    recipientKind: envelope.deviceId === undefined ? "recovery" : "device",
    deviceId: envelope.deviceId ?? null,
    recipientKeyFingerprint: envelope.recipientKeyFingerprint,
    kemCipherText: envelope.kemCipherText,
    wrappedKey: envelope.wrappedKey,
  }));
}

/** The keyring the core answered with, as this package holds one. */
export function sealedUserKeyringFromValue(
  keyring: KeyringValue | undefined,
): SealedUserKeyring | null {
  if (!keyring) return null;
  return {
    version: 1,
    sealingSuite: USER_KEYRING_SEAL_SUITE,
    userId: keyring.userId,
    keyEpoch: keyring.keyEpoch,
    userEncryptionKeyFingerprint: keyring.userEncryptionKeyFingerprint,
    iv: keyring.iv,
    sealed: keyring.sealed,
  };
}

/** The envelopes and keyring a state commits to, as this package holds them. */
export function headArtifactsFromValue(
  value: UserDeviceHeadArtifactsValue | undefined,
): {
  keyEnvelopes: UserKeyEnvelope[];
  sealedUserKeyring: SealedUserKeyring | null;
} {
  if (!value) {
    throw new Error("@tearleads/core answered without a state's artifacts");
  }
  return {
    keyEnvelopes: userKeyEnvelopesFromValue(value.keyEnvelopes),
    sealedUserKeyring: sealedUserKeyringFromValue(value.sealedUserKeyring),
  };
}

/**
 * The signature a signed state holds when it is one the core cannot answer
 * with: any string that is not empty is a signature, and one with a lone
 * surrogate is no Protobuf string. It is read from the artifact that crossed,
 * whose note at `path` holds its code units, and not from the state a second
 * time.
 */
export function illFormedSignature(
  artifact: ArtifactJson,
  path: readonly string[],
): string | undefined {
  const note = artifact.notes.find(
    (candidate) =>
      candidate.utf16 !== undefined &&
      candidate.path.length === path.length &&
      candidate.path.every((segment, index) => segment === path[index]),
  );
  if (!note?.utf16) return undefined;
  const units = new DataView(
    note.utf16.buffer,
    note.utf16.byteOffset,
    note.utf16.byteLength,
  );
  return Array.from({ length: units.byteLength / 2 }, (_, index) =>
    String.fromCharCode(units.getUint16(index * 2)),
  ).join("");
}
