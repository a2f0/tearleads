import { bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
  MAX_USER_DEVICE_STATE_VERSION,
  MAX_USER_DEVICES,
  MAX_USER_KEY_EPOCH,
} from "@tearleads/validators/util";
import { toFingerprint } from "../../primitives/fingerprint";
import { createDeferredSignatureChecks } from "../../signing/deferredSignatureChecks";
import { sign } from "../../signing/sign";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { decodeCanonicalSignature } from "../../signing/verify";
import type { SignatureVerificationInput } from "../../signing/verifyBatch";
import {
  computeKeyingDomainHash,
  encodeDomainPayload,
} from "../core/canonical";
import type { KeyingCanonicalPayload } from "../core/canonicalJsonTypes";
import {
  assertExactKeys,
  normalizeSortedUniqueArray,
  readHashString,
  readNullableHashString,
  readPositiveInteger,
  readSignedAt,
  readString,
  throwVerification,
} from "../core/shared";
import { readSealedUserDeviceDescriptor } from "./userDeviceDescriptor";
import { readSealedUserDeviceLabel } from "./userDeviceLabel";
import { readUuid } from "./userDeviceStateFields";
import {
  type SignedUserDeviceState,
  type UnsignedUserDeviceState,
  USER_DEVICE_STATE_SUITE,
  type UserDeviceEntry,
  type UserDeviceStateSignerKind,
} from "./userDeviceStateTypes";

const LABEL = "user device state";
const UNSIGNED_KEYS = [
  "devices",
  "keyEnvelopesHash",
  "keyEpoch",
  "prevStateHash",
  "rootRecoveryKeyFingerprint",
  "rootSigningKeyFingerprint",
  "sealedUserKeyringHash",
  "signedAt",
  "signerDeviceId",
  "signerKeyFingerprint",
  "signerKind",
  "suite",
  "userEncryptionKeyFingerprint",
  "userId",
  "version",
] as const;

function readEncryptedLabel(value: unknown, label: string): string | null {
  if (value === null) return null;
  return readSealedUserDeviceLabel(value, `${label}.encryptedLabel`).base64;
}

function readEncryptedDescriptor(value: unknown, label: string): string | null {
  if (value === null) return null;
  return readSealedUserDeviceDescriptor(value, `${label}.encryptedDescriptor`)
    .base64;
}

function normalizeUserDeviceEntry(value: unknown): UserDeviceEntry {
  const label = `${LABEL}.devices[]`;
  const record = assertExactKeys(
    value,
    [
      "addedAt",
      "deviceId",
      "encapsulationKeyFingerprint",
      "encryptedDescriptor",
      "encryptedLabel",
      "signingKeyFingerprint",
    ],
    label,
  );
  return {
    deviceId: readUuid(record, "deviceId", label),
    signingKeyFingerprint: readHashString(
      record,
      "signingKeyFingerprint",
      label,
    ),
    encapsulationKeyFingerprint: readHashString(
      record,
      "encapsulationKeyFingerprint",
      label,
    ),
    addedAt: readSignedAt(record, "addedAt", label),
    encryptedLabel: readEncryptedLabel(record.encryptedLabel, label),
    encryptedDescriptor: readEncryptedDescriptor(
      record.encryptedDescriptor,
      label,
    ),
  };
}

function readDevices(value: unknown): UserDeviceEntry[] {
  if (!Array.isArray(value) || value.length > MAX_USER_DEVICES) {
    throwVerification(
      "invalid_shape",
      `${LABEL}.devices must be an array of at most ${MAX_USER_DEVICES} devices`,
    );
  }
  return normalizeSortedUniqueArray(
    value,
    normalizeUserDeviceEntry,
    (device) => device.deviceId,
    `${LABEL}.devices`,
  );
}

function readSignerKind(value: unknown): UserDeviceStateSignerKind {
  if (value !== "device" && value !== "root") {
    throwVerification("invalid_domain", `${LABEL}.signerKind is unsupported`);
  }
  return value;
}

/** Every key a state names must be a different key. */
function assertDistinctKeys(state: UnsignedUserDeviceState): void {
  const signing = new Set([state.rootSigningKeyFingerprint]);
  const encapsulation = new Set([
    state.rootRecoveryKeyFingerprint,
    state.userEncryptionKeyFingerprint,
  ]);
  if (encapsulation.size !== 2) {
    throwVerification(
      "duplicate_entry",
      `${LABEL} reuses the recovery key as the user encryption key`,
    );
  }
  for (const device of state.devices) {
    if (
      signing.has(device.signingKeyFingerprint) ||
      encapsulation.has(device.encapsulationKeyFingerprint)
    ) {
      throwVerification(
        "duplicate_entry",
        `${LABEL}.devices reuses a key another entry or the root holds`,
      );
    }
    signing.add(device.signingKeyFingerprint);
    encapsulation.add(device.encapsulationKeyFingerprint);
  }
}

function assertSigner(state: UnsignedUserDeviceState): void {
  if (state.signerKind === "root") {
    if (
      state.signerDeviceId !== null ||
      state.signerKeyFingerprint !== state.rootSigningKeyFingerprint
    ) {
      throwVerification(
        "signer_mismatch",
        `${LABEL} names a root signer that is not the root signing key`,
      );
    }
    return;
  }
  // A device may sign its own removal, so it need not be in `devices`. The
  // signer's key is its entry's when it has one, and no other entry's ever.
  const entry = state.devices.find(
    (device) => device.deviceId === state.signerDeviceId,
  );
  if (
    state.signerDeviceId === null ||
    state.signerKeyFingerprint === state.rootSigningKeyFingerprint ||
    state.devices.some(
      (device) =>
        (device === entry) !==
        (device.signingKeyFingerprint === state.signerKeyFingerprint),
    )
  ) {
    throwVerification(
      "signer_mismatch",
      `${LABEL} names a device signer inconsistent with its devices`,
    );
  }
  if (
    state.version > MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION ||
    state.keyEpoch > MAX_DEVICE_SIGNED_USER_KEY_EPOCH
  ) {
    throwVerification(
      "unauthorized",
      `${LABEL} version or key epoch is reserved for the root identity`,
    );
  }
}

export function normalizeUnsignedUserDeviceState(
  value: unknown,
): UnsignedUserDeviceState {
  const record = assertExactKeys(value, UNSIGNED_KEYS, LABEL);
  if (record.suite !== USER_DEVICE_STATE_SUITE) {
    throwVerification("invalid_domain", `${LABEL}.suite is unsupported`);
  }
  const version = readPositiveInteger(record, "version", LABEL);
  const keyEpoch = readPositiveInteger(record, "keyEpoch", LABEL);
  // A key epoch opens at version 1 and advances by at most one per version.
  if (
    version > MAX_USER_DEVICE_STATE_VERSION ||
    keyEpoch > version ||
    keyEpoch > MAX_USER_KEY_EPOCH
  ) {
    throwVerification(
      "invalid_shape",
      `${LABEL} version or key epoch is out of range`,
    );
  }
  const signerKind = readSignerKind(record.signerKind);
  const state: UnsignedUserDeviceState = {
    suite: USER_DEVICE_STATE_SUITE,
    userId: readUuid(record, "userId", LABEL),
    version,
    prevStateHash: readNullableHashString(record, "prevStateHash", LABEL),
    keyEpoch,
    rootSigningKeyFingerprint: readHashString(
      record,
      "rootSigningKeyFingerprint",
      LABEL,
    ),
    rootRecoveryKeyFingerprint: readHashString(
      record,
      "rootRecoveryKeyFingerprint",
      LABEL,
    ),
    userEncryptionKeyFingerprint: readHashString(
      record,
      "userEncryptionKeyFingerprint",
      LABEL,
    ),
    devices: readDevices(record.devices),
    keyEnvelopesHash: readHashString(record, "keyEnvelopesHash", LABEL),
    sealedUserKeyringHash: readNullableHashString(
      record,
      "sealedUserKeyringHash",
      LABEL,
    ),
    signedAt: readSignedAt(record, "signedAt", LABEL),
    signerKind,
    signerDeviceId:
      record.signerDeviceId === null
        ? null
        : readUuid(record, "signerDeviceId", LABEL),
    signerKeyFingerprint: readHashString(record, "signerKeyFingerprint", LABEL),
  };
  if ((state.prevStateHash === null) !== (state.version === 1)) {
    throwVerification(
      "invalid_shape",
      `${LABEL}.prevStateHash must be null exactly at version 1`,
    );
  }
  if ((state.sealedUserKeyringHash === null) !== (state.keyEpoch === 1)) {
    throwVerification(
      "invalid_shape",
      `${LABEL}.sealedUserKeyringHash must be null exactly at key epoch 1`,
    );
  }
  assertDistinctKeys(state);
  assertSigner(state);
  return state;
}

export function toUnsignedUserDeviceState(
  state: UnsignedUserDeviceState,
): UnsignedUserDeviceState {
  return {
    suite: state.suite,
    userId: state.userId,
    version: state.version,
    prevStateHash: state.prevStateHash,
    keyEpoch: state.keyEpoch,
    rootSigningKeyFingerprint: state.rootSigningKeyFingerprint,
    rootRecoveryKeyFingerprint: state.rootRecoveryKeyFingerprint,
    userEncryptionKeyFingerprint: state.userEncryptionKeyFingerprint,
    devices: state.devices,
    keyEnvelopesHash: state.keyEnvelopesHash,
    sealedUserKeyringHash: state.sealedUserKeyringHash,
    signedAt: state.signedAt,
    signerKind: state.signerKind,
    signerDeviceId: state.signerDeviceId,
    signerKeyFingerprint: state.signerKeyFingerprint,
  };
}

export function normalizeSignedUserDeviceState(
  value: unknown,
): SignedUserDeviceState {
  const record = assertExactKeys(value, [...UNSIGNED_KEYS, "signature"], LABEL);
  const { signature: _signature, ...unsigned } = record;
  return {
    ...normalizeUnsignedUserDeviceState(unsigned),
    signature: readString(record, "signature", LABEL),
  };
}

function signingBytes(state: UnsignedUserDeviceState): Uint8Array {
  const payload: KeyingCanonicalPayload<UnsignedUserDeviceState> = state;
  return encodeDomainPayload(
    "tearleads.keying.user-device-state-signing",
    payload,
  );
}

/**
 * The hash a successor's `prevStateHash` and every citation name. It covers the
 * signed fields and not the signature, so a state has one hash however many
 * times it is signed.
 */
export async function computeUserDeviceStateHash(
  state: UnsignedUserDeviceState,
): Promise<string> {
  const payload: KeyingCanonicalPayload<UnsignedUserDeviceState> =
    normalizeUnsignedUserDeviceState(toUnsignedUserDeviceState(state));
  return computeKeyingDomainHash("tearleads.keying.user-device-state", payload);
}

export async function signUserDeviceState(
  state: UnsignedUserDeviceState,
  signingPrivateKey: Uint8Array,
): Promise<SignedUserDeviceState> {
  const normalized = normalizeUnsignedUserDeviceState(state);
  return {
    ...normalized,
    signature: bytesToBase64(sign(signingBytes(normalized), signingPrivateKey)),
  };
}

/** The refusals that need no signature mathematics, then what is left to verify. */
async function signatureToVerify(
  state: SignedUserDeviceState,
  signerPublicKey: Uint8Array,
): Promise<SignatureVerificationInput> {
  if ((await toFingerprint(signerPublicKey)) !== state.signerKeyFingerprint) {
    throwVerification(
      "signer_mismatch",
      `${LABEL} signer fingerprint does not match the signer public key`,
    );
  }
  const signature = decodeCanonicalSignature(state.signature);
  if (!signature) throwSignatureInvalid();
  return {
    signature,
    message: signingBytes(toUnsignedUserDeviceState(state)),
    publicKey: signerPublicKey,
  };
}

function throwSignatureInvalid(): never {
  throwVerification("signature_mismatch", `${LABEL} signature is invalid`);
}

/**
 * Checks one state's signature against the key its signer fields name. Whether
 * that key may sign is the chain's question, not this function's.
 */
export async function assertUserDeviceStateSignature(
  state: SignedUserDeviceState,
  signerPublicKey: Uint8Array,
): Promise<void> {
  const { signature, message, publicKey } = await signatureToVerify(
    state,
    signerPublicKey,
  );
  if (!verifyHistorySignature(signature, message, publicKey)) {
    throwSignatureInvalid();
  }
}

/**
 * `assertUserDeviceStateSignature` for a run of states whose signatures are
 * verified together. `hold` refuses at once what needs no mathematics and
 * holds the signature; nothing held is verified until `settle`, so a caller
 * must settle before it reports anything, a refusal included.
 */
export function createUserDeviceStateSignatureChecks() {
  const held = createDeferredSignatureChecks(verifyHistorySignature);
  return {
    async hold(
      state: SignedUserDeviceState,
      signerPublicKey: Uint8Array,
    ): Promise<void> {
      if (!held.hold(await signatureToVerify(state, signerPublicKey))) {
        throwSignatureInvalid();
      }
    },
    settle(): void {
      if (!held.settle()) throwSignatureInvalid();
    },
  };
}
