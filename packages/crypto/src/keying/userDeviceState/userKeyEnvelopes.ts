import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { USER_KEY_EPOCH_SECRET_BYTES } from "@tearleads/validators/util";
import { isMlKem1024PublicKey } from "../../encapsulation/generateKeyPair";
import { unwrapDek } from "../../encapsulation/unwrapDek";
import { wrapDekForRecipients } from "../../encapsulation/wrapDek";
import { toFingerprint } from "../../primitives/fingerprint";
import { encodeArtifactJson } from "../core/artifactJson";
import { digestHex } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { throwVerification } from "../core/shared";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import type {
  UnsignedUserDeviceState,
  UserKeyEnvelope,
} from "./userDeviceStateTypes";
import {
  headArtifactsFromValue,
  trustedUserDeviceState,
  USER_KEY_ENVELOPES_BOUND,
  userKeyEnvelopesFromValue,
} from "./userDeviceWire";
import { computeUserEncryptionKeyFingerprint } from "./userKeyEpoch";

/** An envelope set in canonical form, and the hash a state signs it by. */
function normalized(value: unknown) {
  const { outcome } = userDeviceStateClient.normalizeUserKeyEnvelopes({
    keyEnvelopes: encodeArtifactJson(value, USER_KEY_ENVELOPES_BOUND),
  });
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  return {
    envelopes: userKeyEnvelopesFromValue(outcome.value.keyEnvelopes),
    hash: outcome.value.hash,
  };
}

/** Device envelopes by device id, then the one recovery envelope. */
export function normalizeUserKeyEnvelopes(value: unknown): UserKeyEnvelope[] {
  return normalized(value).envelopes;
}

export async function computeUserKeyEnvelopesHash(
  value: unknown,
): Promise<string> {
  return digestHex({ case: "digest", value: normalized(value).hash });
}

/**
 * The envelope set a state commits to must wrap its key epoch to exactly its
 * active devices and the recovery key: no device left out, none kept in.
 */
export async function assertUserKeyEnvelopesMatchState(
  state: UnsignedUserDeviceState,
  value: unknown,
): Promise<UserKeyEnvelope[]> {
  const { outcome } = userDeviceStateClient.verifyUserDeviceHeadArtifacts({
    head: trustedUserDeviceState(state),
    keyEnvelopes: encodeArtifactJson(value, USER_KEY_ENVELOPES_BOUND),
  });
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  return headArtifactsFromValue(outcome.value).keyEnvelopes;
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
