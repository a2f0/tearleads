import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_DEVICES,
  USER_KEY_EPOCH_SECRET_BYTES,
} from "@tearleads/validators/util";
import {
  isMlKem1024PublicKey,
  ML_KEM1024_CIPHERTEXT_BYTES,
} from "../../encapsulation/generateKeyPair";
import { unwrapDek } from "../../encapsulation/unwrapDek";
import { wrapDekForRecipients } from "../../encapsulation/wrapDek";
import { toFingerprint } from "../../primitives/fingerprint";
import { AES_GCM_TAG_BYTES } from "../../primitives/symmetric";
import { computeKeyingDomainHash } from "../core/canonical";
import type { KeyingCanonicalPayload } from "../core/canonicalJsonTypes";
import {
  assertExactKeys,
  compareCanonicalStrings,
  normalizeSortedUniqueArray,
  readHashString,
  throwVerification,
} from "../core/shared";
import { readFixedBase64, readUuid } from "./userDeviceStateFields";
import type {
  UnsignedUserDeviceState,
  UserKeyEnvelope,
} from "./userDeviceStateTypes";
import { computeUserEncryptionKeyFingerprint } from "./userKeyEpoch";

const LABEL = "user key envelope";

function normalizeUserKeyEnvelope(value: unknown): UserKeyEnvelope {
  const record = assertExactKeys(
    value,
    [
      "deviceId",
      "kemCipherText",
      "recipientKeyFingerprint",
      "recipientKind",
      "wrappedKey",
    ],
    LABEL,
  );
  const { recipientKind } = record;
  if (recipientKind !== "device" && recipientKind !== "recovery") {
    throwVerification(
      "invalid_domain",
      `${LABEL}.recipientKind is unsupported`,
    );
  }
  if ((recipientKind === "recovery") !== (record.deviceId === null)) {
    throwVerification(
      "invalid_shape",
      `${LABEL}.deviceId must be null exactly for the recovery envelope`,
    );
  }
  return {
    recipientKind,
    deviceId:
      recipientKind === "recovery" ? null : readUuid(record, "deviceId", LABEL),
    recipientKeyFingerprint: readHashString(
      record,
      "recipientKeyFingerprint",
      LABEL,
    ),
    kemCipherText: readFixedBase64(
      record,
      "kemCipherText",
      LABEL,
      ML_KEM1024_CIPHERTEXT_BYTES,
    ),
    wrappedKey: readFixedBase64(
      record,
      "wrappedKey",
      LABEL,
      USER_KEY_EPOCH_SECRET_BYTES + AES_GCM_TAG_BYTES,
    ),
  };
}

/** Device envelopes by device id, then the one recovery envelope. */
function envelopeOrderKey(envelope: UserKeyEnvelope): string {
  return envelope.deviceId === null
    ? "recovery"
    : `device:${envelope.deviceId}`;
}

export function normalizeUserKeyEnvelopes(value: unknown): UserKeyEnvelope[] {
  if (!Array.isArray(value) || value.length > MAX_USER_DEVICES + 1) {
    throwVerification(
      "invalid_shape",
      `user key envelopes must be an array of at most ${MAX_USER_DEVICES} device envelopes and the recovery envelope`,
    );
  }
  const envelopes = normalizeSortedUniqueArray(
    value,
    normalizeUserKeyEnvelope,
    envelopeOrderKey,
    "user key envelopes",
  );
  if (envelopes.at(-1)?.recipientKind !== "recovery") {
    throwVerification(
      "missing_dependency",
      "user key envelopes must include the recovery envelope",
    );
  }
  return envelopes;
}

export async function computeUserKeyEnvelopesHash(
  value: unknown,
): Promise<string> {
  const payload: KeyingCanonicalPayload<UserKeyEnvelope[]> =
    normalizeUserKeyEnvelopes(value);
  return computeKeyingDomainHash(
    "tearleads.keying.user-key-envelopes",
    payload,
  );
}

/**
 * The envelope set a state commits to must wrap its key epoch to exactly its
 * active devices and the recovery key: no device left out, none kept in.
 */
export async function assertUserKeyEnvelopesMatchState(
  state: UnsignedUserDeviceState,
  value: unknown,
): Promise<UserKeyEnvelope[]> {
  const envelopes = normalizeUserKeyEnvelopes(value);
  if (
    (await computeUserKeyEnvelopesHash(envelopes)) !== state.keyEnvelopesHash
  ) {
    throwVerification(
      "hash_mismatch",
      "user key envelopes do not match the hash their state signs",
    );
  }
  const expected = [
    ...state.devices
      .map((device) => ({
        deviceId: device.deviceId,
        fingerprint: device.encapsulationKeyFingerprint,
      }))
      .sort((left, right) =>
        compareCanonicalStrings(left.deviceId, right.deviceId),
      ),
    { deviceId: null, fingerprint: state.rootRecoveryKeyFingerprint },
  ];
  if (
    envelopes.length !== expected.length ||
    envelopes.some(
      (envelope, index) =>
        envelope.deviceId !== expected[index]?.deviceId ||
        envelope.recipientKeyFingerprint !== expected[index]?.fingerprint,
    )
  ) {
    throwVerification(
      "object_mismatch",
      "user key envelopes do not cover exactly the active devices and the recovery key",
    );
  }
  return envelopes;
}

export async function wrapUserKeyEpochSecret(input: {
  readonly secret: Uint8Array;
  readonly devices: readonly {
    readonly deviceId: string;
    readonly encapsulationPublicKey: Uint8Array;
  }[];
  readonly rootRecoveryPublicKey: Uint8Array;
}): Promise<UserKeyEnvelope[]> {
  if (input.secret.byteLength !== USER_KEY_EPOCH_SECRET_BYTES) {
    throwVerification(
      "invalid_shape",
      `user key epoch secret must be ${USER_KEY_EPOCH_SECRET_BYTES} bytes`,
    );
  }
  const recipients = [
    ...input.devices.map((device) => ({
      deviceId: device.deviceId,
      publicKey: device.encapsulationPublicKey,
    })),
    { deviceId: null, publicKey: input.rootRecoveryPublicKey },
  ];
  const fingerprints = new Set<string>();
  for (const recipient of recipients) {
    if (!isMlKem1024PublicKey(recipient.publicKey)) {
      throwVerification(
        "invalid_shape",
        "user key envelope recipient is not an ML-KEM-1024 public key",
      );
    }
    fingerprints.add(await toFingerprint(recipient.publicKey));
  }
  if (fingerprints.size !== recipients.length) {
    throwVerification(
      "duplicate_entry",
      "user key envelope recipients must hold different keys",
    );
  }
  const wrapped = await wrapDekForRecipients(
    input.secret,
    recipients.map((recipient) => recipient.publicKey),
  );
  return normalizeUserKeyEnvelopes(
    wrapped.map((entry, index) => {
      const deviceId = recipients[index]?.deviceId ?? null;
      return {
        recipientKind: deviceId === null ? "recovery" : "device",
        deviceId,
        recipientKeyFingerprint: entry.keyFingerprint,
        kemCipherText: bytesToBase64(entry.kemCipherText),
        wrappedKey: bytesToBase64(entry.wrappedKey),
      };
    }),
  );
}

/**
 * Unwraps the key epoch's secret for one recipient and proves it is the secret
 * the state commits to. The envelope carries no associated data, so this check
 * is what binds the bytes to `state`.
 */
export async function unwrapUserKeyEpochSecret(input: {
  readonly state: UnsignedUserDeviceState;
  readonly keyEnvelopes: unknown;
  /** The unwrapping device, or null to unwrap with the recovery key. */
  readonly deviceId: string | null;
  readonly secretKey: Uint8Array;
}): Promise<Uint8Array> {
  const envelopes = await assertUserKeyEnvelopesMatchState(
    input.state,
    input.keyEnvelopes,
  );
  const envelope = envelopes.find(
    (candidate) => candidate.deviceId === input.deviceId,
  );
  if (!envelope) {
    throwVerification(
      "missing_dependency",
      "user key envelopes hold no envelope for this recipient",
    );
  }
  const secret = await unwrapDek(
    [
      {
        keyFingerprint: envelope.recipientKeyFingerprint,
        kemCipherText: base64ToBytes(envelope.kemCipherText),
        wrappedKey: base64ToBytes(envelope.wrappedKey),
      },
    ],
    input.secretKey,
  ).catch(() =>
    throwVerification(
      "object_mismatch",
      "user key envelope does not open under this recipient's secret key",
    ),
  );
  if (
    secret.byteLength !== USER_KEY_EPOCH_SECRET_BYTES ||
    (await computeUserEncryptionKeyFingerprint(secret)) !==
      input.state.userEncryptionKeyFingerprint
  ) {
    throwVerification(
      "hash_mismatch",
      "unwrapped user key epoch secret is not the one its state commits to",
    );
  }
  return secret;
}
