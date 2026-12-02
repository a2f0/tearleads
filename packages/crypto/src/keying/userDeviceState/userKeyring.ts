import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_KEY_EPOCH,
  SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES,
  SEALED_USER_KEYRING_ENTRY_BYTES,
  SEALED_USER_KEYRING_HEADER_BYTES,
  sealedUserKeyringBytes,
  USER_KEY_EPOCH_SECRET_BYTES,
} from "@tearleads/validators/util";
import { bytesToHex, hexToBytes } from "../../primitives/hex";
import {
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  decryptWithDek,
  encryptWithDek,
} from "../../primitives/symmetric";
import {
  computeKeyingDomainHash,
  serializeKeyingCanonicalJson,
} from "../core/canonical";
import type { KeyingCanonicalPayload } from "../core/canonicalJsonTypes";
import {
  assertExactKeys,
  readHashString,
  readPositiveInteger,
  throwVerification,
} from "../core/shared";
import {
  readFixedBase64,
  readSizedBase64,
  readUuid,
} from "./userDeviceStateFields";
import {
  type SealedUserKeyring,
  type UnsignedUserDeviceState,
  USER_KEYRING_SEAL_SUITE,
  type UserKeyringEntry,
} from "./userDeviceStateTypes";
import {
  computeUserEncryptionKeyFingerprint,
  deriveUserKeyringSealKey,
} from "./userKeyEpoch";

/**
 * Sealed-keyring plaintext, fixed width by construction as the container KEK
 * keyring is: an 8-byte header (u32 BE format version, u32 BE entry count),
 * then one 64-byte record per predecessor key epoch in ascending order (the
 * epoch's 32-byte user encryption key fingerprint, then its 32-byte secret).
 * Record i is key epoch i + 1, so the sealed length is an equality.
 */
const USER_KEYRING_FORMAT_VERSION = 1;
const LABEL = "sealed user keyring";
const TEXT_ENCODER = new TextEncoder();

if (
  SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES !== AES_GCM_TAG_BYTES ||
  SEALED_USER_KEYRING_ENTRY_BYTES !== 32 + USER_KEY_EPOCH_SECRET_BYTES
) {
  throw new Error("User keyring wire arithmetic does not match its layout");
}

function additionalData(keyring: {
  readonly userId: string;
  readonly keyEpoch: number;
  readonly userEncryptionKeyFingerprint: string;
}): Uint8Array {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.user-keyring.aad",
      payload: {
        version: 1,
        sealingSuite: USER_KEYRING_SEAL_SUITE,
        userId: keyring.userId,
        keyEpoch: keyring.keyEpoch,
        userEncryptionKeyFingerprint: keyring.userEncryptionKeyFingerprint,
      },
    }),
  );
}

export function normalizeSealedUserKeyring(value: unknown): SealedUserKeyring {
  const record = assertExactKeys(
    value,
    [
      "iv",
      "keyEpoch",
      "sealed",
      "sealingSuite",
      "userEncryptionKeyFingerprint",
      "userId",
      "version",
    ],
    LABEL,
  );
  if (record.version !== 1 || record.sealingSuite !== USER_KEYRING_SEAL_SUITE) {
    throwVerification(
      "invalid_domain",
      `${LABEL} version or suite is unsupported`,
    );
  }
  const keyEpoch = readPositiveInteger(record, "keyEpoch", LABEL);
  if (keyEpoch < 2 || keyEpoch > MAX_USER_KEY_EPOCH) {
    throwVerification(
      "invalid_shape",
      `${LABEL}.keyEpoch must be in [2, ${MAX_USER_KEY_EPOCH}]`,
    );
  }
  return {
    version: 1,
    sealingSuite: USER_KEYRING_SEAL_SUITE,
    userId: readUuid(record, "userId", LABEL),
    keyEpoch,
    userEncryptionKeyFingerprint: readHashString(
      record,
      "userEncryptionKeyFingerprint",
      LABEL,
    ),
    iv: readFixedBase64(record, "iv", LABEL, AES_GCM_IV_BYTES),
    sealed: readSizedBase64(
      record,
      "sealed",
      LABEL,
      sealedUserKeyringBytes(keyEpoch),
    ),
  };
}

export async function computeSealedUserKeyringHash(
  value: unknown,
): Promise<string> {
  const payload: KeyingCanonicalPayload<SealedUserKeyring> =
    normalizeSealedUserKeyring(value);
  return computeKeyingDomainHash("tearleads.keying.user-keyring", payload);
}

/**
 * A state at key epoch 1 has no keyring; any later state commits to one sealed
 * for exactly its user, key epoch, and user encryption key.
 */
export async function assertSealedUserKeyringMatchesState(
  state: UnsignedUserDeviceState,
  value: unknown,
): Promise<SealedUserKeyring | null> {
  if (value === null || state.sealedUserKeyringHash === null) {
    if (value !== null || state.sealedUserKeyringHash !== null) {
      throwVerification(
        "missing_dependency",
        `${LABEL} must be present exactly when its state commits to one`,
      );
    }
    return null;
  }
  const keyring = normalizeSealedUserKeyring(value);
  if (
    (await computeSealedUserKeyringHash(keyring)) !==
    state.sealedUserKeyringHash
  ) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} does not match the hash its state signs`,
    );
  }
  if (
    keyring.userId !== state.userId ||
    keyring.keyEpoch !== state.keyEpoch ||
    keyring.userEncryptionKeyFingerprint !== state.userEncryptionKeyFingerprint
  ) {
    throwVerification(
      "object_mismatch",
      `${LABEL} is sealed for a different user or key epoch than its state`,
    );
  }
  return keyring;
}

async function encodeEntries(
  predecessorSecrets: readonly Uint8Array[],
  currentSecret: Uint8Array,
): Promise<Uint8Array> {
  const plaintext = new Uint8Array(
    SEALED_USER_KEYRING_HEADER_BYTES +
      predecessorSecrets.length * SEALED_USER_KEYRING_ENTRY_BYTES,
  );
  const view = new DataView(plaintext.buffer);
  view.setUint32(0, USER_KEYRING_FORMAT_VERSION);
  view.setUint32(4, predecessorSecrets.length);
  const seen = new Set([bytesToHex(currentSecret)]);
  for (const [index, secret] of predecessorSecrets.entries()) {
    const secretHex = bytesToHex(secret);
    if (seen.has(secretHex)) {
      throwVerification(
        "key_epoch_reuse",
        `user keyring entry ${index} reuses a key epoch secret`,
      );
    }
    seen.add(secretHex);
    const offset =
      SEALED_USER_KEYRING_HEADER_BYTES +
      index * SEALED_USER_KEYRING_ENTRY_BYTES;
    plaintext.set(
      hexToBytes(await computeUserEncryptionKeyFingerprint(secret)),
      offset,
    );
    plaintext.set(secret, offset + 32);
  }
  return plaintext;
}

/** Seals every predecessor epoch's secret, oldest first, under `currentSecret`. */
export async function sealUserKeyring(input: {
  readonly userId: string;
  readonly currentSecret: Uint8Array;
  readonly predecessorSecrets: readonly Uint8Array[];
}): Promise<SealedUserKeyring> {
  // Refused before any per-entry key derivation runs.
  if (
    input.predecessorSecrets.length < 1 ||
    input.predecessorSecrets.length >= MAX_USER_KEY_EPOCH
  ) {
    throwVerification(
      "invalid_shape",
      `${LABEL} holds 1 to ${MAX_USER_KEY_EPOCH - 1} predecessor key epochs`,
    );
  }
  const metadata = {
    userId: input.userId,
    keyEpoch: input.predecessorSecrets.length + 1,
    userEncryptionKeyFingerprint: await computeUserEncryptionKeyFingerprint(
      input.currentSecret,
    ),
  };
  const encrypted = await encryptWithDek(
    await encodeEntries(input.predecessorSecrets, input.currentSecret),
    deriveUserKeyringSealKey(input.currentSecret),
    additionalData(metadata),
  );
  return normalizeSealedUserKeyring({
    version: 1,
    sealingSuite: USER_KEYRING_SEAL_SUITE,
    ...metadata,
    iv: bytesToBase64(encrypted.iv),
    sealed: bytesToBase64(encrypted.ciphertext),
  });
}

/**
 * Opens a keyring with the current epoch's secret and proves each recovered
 * secret derives the user encryption key its record names. A caller holding a
 * verified chain still compares those fingerprints with the chain's epochs.
 */
export async function openUserKeyring(input: {
  readonly keyring: unknown;
  readonly currentSecret: Uint8Array;
}): Promise<UserKeyringEntry[]> {
  const keyring = normalizeSealedUserKeyring(input.keyring);
  if (
    (await computeUserEncryptionKeyFingerprint(input.currentSecret)) !==
    keyring.userEncryptionKeyFingerprint
  ) {
    throwVerification(
      "object_mismatch",
      `${LABEL} is not sealed under this key epoch secret`,
    );
  }
  const plaintext = await decryptWithDek(
    {
      iv: base64ToBytes(keyring.iv),
      ciphertext: base64ToBytes(keyring.sealed),
    },
    deriveUserKeyringSealKey(input.currentSecret),
    additionalData(keyring),
  ).catch(() =>
    throwVerification(
      "hash_mismatch",
      `${LABEL} does not authenticate for its user and key epoch`,
    ),
  );
  const view = new DataView(
    plaintext.buffer,
    plaintext.byteOffset,
    plaintext.byteLength,
  );
  if (
    view.getUint32(0) !== USER_KEYRING_FORMAT_VERSION ||
    view.getUint32(4) !== keyring.keyEpoch - 1
  ) {
    throwVerification(
      "invalid_shape",
      `${LABEL} plaintext does not match its key epoch`,
    );
  }
  const entries: UserKeyringEntry[] = [];
  const seen = new Set([keyring.userEncryptionKeyFingerprint]);
  for (let index = 0; index < keyring.keyEpoch - 1; index += 1) {
    const offset =
      SEALED_USER_KEYRING_HEADER_BYTES +
      index * SEALED_USER_KEYRING_ENTRY_BYTES;
    const secret = plaintext.slice(offset + 32, offset + 64);
    const userEncryptionKeyFingerprint = bytesToHex(
      plaintext.subarray(offset, offset + 32),
    );
    if (
      (await computeUserEncryptionKeyFingerprint(secret)) !==
      userEncryptionKeyFingerprint
    ) {
      throwVerification(
        "hash_mismatch",
        `user keyring entry ${index} does not derive the key it names`,
      );
    }
    if (seen.has(userEncryptionKeyFingerprint)) {
      throwVerification(
        "key_epoch_reuse",
        `user keyring entry ${index} repeats a key epoch`,
      );
    }
    seen.add(userEncryptionKeyFingerprint);
    entries.push({ keyEpoch: index + 1, userEncryptionKeyFingerprint, secret });
  }
  return entries;
}
