import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_KEY_EPOCH,
  SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES,
  SEALED_USER_KEYRING_ENTRY_BYTES,
  SEALED_USER_KEYRING_HEADER_BYTES,
  USER_KEY_EPOCH_SECRET_BYTES,
} from "@tearleads/validators/util";
import { bytesToHex, hexToBytes } from "../../primitives/hex";
import { decryptWithDek, encryptWithDek } from "../../primitives/symmetric";
import { encodeArtifactJson } from "../core/artifactJson";
import { keyingDomainBytes } from "../core/canonical";
import { digestHex } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import {
  assertKeyRecordLayout,
  decodeKeyRecords,
  encodeKeyRecords,
  type KeyRecord,
} from "../core/keyRecords";
import { throwVerification } from "../core/shared";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import {
  type SealedUserKeyring,
  type UnsignedUserDeviceState,
  USER_KEYRING_SEAL_SUITE,
  type UserKeyringEntry,
} from "./userDeviceStateTypes";
import {
  SEALED_USER_KEYRING_BOUND,
  sealedUserKeyringFromValue,
  trustedUserDeviceState,
} from "./userDeviceWire";
import {
  computeUserEncryptionKeyFingerprint,
  deriveUserKeyringSealKey,
} from "./userKeyEpoch";

const LABEL = "sealed user keyring";

/**
 * The plaintext is laid out as `keyRecords.ts` says: each record is a key
 * epoch's user encryption key fingerprint, then its secret.
 */
assertKeyRecordLayout("User keyring", {
  headerBytes: SEALED_USER_KEYRING_HEADER_BYTES,
  entryBytes: SEALED_USER_KEYRING_ENTRY_BYTES,
  keyBytes: USER_KEY_EPOCH_SECRET_BYTES,
  aeadOverheadBytes: SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES,
});

function additionalData(keyring: {
  readonly userId: string;
  readonly keyEpoch: number;
  readonly userEncryptionKeyFingerprint: string;
}): Uint8Array {
  return keyingDomainBytes("tearleads.user-keyring.aad", {
    version: 1,
    sealingSuite: USER_KEYRING_SEAL_SUITE,
    userId: keyring.userId,
    keyEpoch: keyring.keyEpoch,
    userEncryptionKeyFingerprint: keyring.userEncryptionKeyFingerprint,
  });
}

/** A keyring in canonical form, and the hash a state signs it by. */
function normalized(value: unknown) {
  const { outcome } = userDeviceStateClient.normalizeSealedUserKeyring({
    sealedUserKeyring: encodeArtifactJson(value, SEALED_USER_KEYRING_BOUND),
  });
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  const sealedUserKeyring = sealedUserKeyringFromValue(
    outcome.value.sealedUserKeyring,
  );
  if (!sealedUserKeyring) {
    throw new Error("@tearleads/core answered without a sealed user keyring");
  }
  return { keyring: sealedUserKeyring, hash: outcome.value.hash };
}

export function normalizeSealedUserKeyring(value: unknown): SealedUserKeyring {
  return normalized(value).keyring;
}

export async function computeSealedUserKeyringHash(
  value: unknown,
): Promise<string> {
  return digestHex({ case: "digest", value: normalized(value).hash });
}

/**
 * A state at key epoch 1 has no keyring; any later state commits to one sealed
 * for exactly its user, key epoch, and user encryption key.
 */
export async function assertSealedUserKeyringMatchesState(
  state: UnsignedUserDeviceState,
  value: unknown,
): Promise<SealedUserKeyring | null> {
  const { outcome } = userDeviceStateClient.verifyUserDeviceHeadArtifacts({
    head: trustedUserDeviceState(state),
    sealedUserKeyring: encodeArtifactJson(value, SEALED_USER_KEYRING_BOUND),
  });
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  return sealedUserKeyringFromValue(outcome.value.sealedUserKeyring);
}

async function encodeEntries(
  predecessorSecrets: readonly Uint8Array[],
  currentSecret: Uint8Array,
): Promise<Uint8Array> {
  const records: KeyRecord[] = [];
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
    records.push({
      name: hexToBytes(await computeUserEncryptionKeyFingerprint(secret)),
      keyMaterial: secret,
    });
  }
  return encodeKeyRecords(records);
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
  const mismatch = `${LABEL} plaintext does not match its key epoch`;
  const records = decodeKeyRecords(plaintext, keyring.keyEpoch - 1, {
    version: mismatch,
    count: mismatch,
  });
  const entries: UserKeyringEntry[] = [];
  const seen = new Set([keyring.userEncryptionKeyFingerprint]);
  for (const [index, { keyMaterial: secret, name }] of records.entries()) {
    const userEncryptionKeyFingerprint = bytesToHex(name);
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
