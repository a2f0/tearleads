import { describeSchema } from "../jsonSchemaAnnotations";
import { CommitUserDeviceStateRequestSchema } from "../request";
import {
  CommitUserDeviceStateResponseSchema,
  UserDeviceChainResponseSchema,
  UserDeviceKeysResponseSchema,
  UserDeviceStateErrorResponseSchema,
} from "../response";
import {
  SealedUserKeyringSchema,
  SignedUserDeviceStateSchema,
  UserDeviceStateHeadSchema,
  UserDeviceStateLinkSchema,
  UserKeyEnvelopeSchema,
} from "../userDeviceStateSchemas";

describeSchema(
  SignedUserDeviceStateSchema,
  "One signed state of a user's device chain: which per-device keys act for the user's root identity, and the user encryption key that wraps target.",
  {
    devices:
      "Every active device, ordered by device id, each with its two key fingerprints, the signing time of the state that added it, and an optional sealed label.",
    keyEnvelopesHash:
      "Hash of the key envelopes that wrap this state's key epoch.",
    keyEpoch:
      "The user encryption key's epoch. It starts at 1 and advances by one when a device is removed or the key is rotated.",
    prevStateHash: "Hash of the previous state; null only at version 1.",
    rootRecoveryKeyFingerprint:
      "SHA-256 fingerprint of the root identity's ML-KEM-1024 recovery key.",
    rootSigningKeyFingerprint:
      "SHA-256 fingerprint of the root identity's ML-DSA-87 signing key.",
    sealedUserKeyringHash:
      "Hash of the sealed keyring of earlier key epochs; null only at key epoch 1.",
    signature:
      "Base64 ML-DSA-87 signature over every other field, by the key `signerKeyFingerprint` names.",
    signedAt: "Canonical ISO-8601 UTC signing time.",
    signerDeviceId: "The signing device; null when the root identity signed.",
    signerKeyFingerprint: "SHA-256 fingerprint of the signing key.",
    signerKind:
      "`root` for the root identity, which signs genesis and may sign any successor; `device` for a device the previous state holds active.",
    suite: "The state format and its algorithms.",
    userEncryptionKeyFingerprint:
      "SHA-256 fingerprint of this key epoch's ML-KEM-1024 user encryption key.",
    version: "Position in the chain, starting at 1.",
  },
);

describeSchema(
  UserDeviceStateLinkSchema,
  "A signed device state with exactly the public keys it introduces.",
  {
    addedDeviceKeys:
      "Base64 public keys of the devices this state adds. Keys of devices an earlier state added are not repeated.",
    userEncryptionPublicKey:
      "Base64 ML-KEM-1024 user encryption key when this state opens a key epoch; null when it keeps the previous one.",
  },
);

describeSchema(
  UserKeyEnvelopeSchema,
  "A key epoch's secret wrapped to one active device or to the root recovery key.",
  {
    deviceId: "The recipient device; null for the recovery envelope.",
    kemCipherText: "Base64 ML-KEM-1024 ciphertext.",
    recipientKeyFingerprint:
      "SHA-256 fingerprint of the recipient's encapsulation key.",
    recipientKind: "`device` or `recovery`.",
    wrappedKey: "Base64 AES-256-GCM wrap of the 32-byte key epoch secret.",
  },
);

describeSchema(
  SealedUserKeyringSchema,
  "Every earlier key epoch's secret, sealed under the current key epoch so a newly paired device reads retained history.",
  {
    iv: "Base64 AES-GCM IV.",
    keyEpoch: "The key epoch that seals the keyring; at least 2.",
    sealed:
      "Base64 ciphertext whose length is fixed by `keyEpoch`: an 8-byte header and 64 bytes per earlier epoch, plus the tag.",
    sealingSuite: "The sealing algorithm.",
    userEncryptionKeyFingerprint:
      "SHA-256 fingerprint of the sealing epoch's user encryption key.",
    version: "Keyring format version, 1.",
  },
);

describeSchema(
  UserDeviceStateHeadSchema,
  "The newest state of a user's device chain.",
  {
    stateHash: "Hash of the head state.",
    version: "Version of the head state.",
  },
);

describeSchema(
  CommitUserDeviceStateRequestSchema,
  "The next state of the caller's device chain with the artifacts it signs.",
  {
    keyEnvelopes:
      "The key epoch wrapped to exactly the state's active devices and the recovery key.",
    link: "The signed state and the public keys it introduces.",
    sealedUserKeyring:
      "The sealed keyring the state signs; null at key epoch 1.",
  },
);

describeSchema(
  CommitUserDeviceStateResponseSchema,
  "The chain's head after the commit.",
);

describeSchema(
  UserDeviceChainResponseSchema,
  "One page of a user's device chain. Clients verify it against the user's pinned root identity before using any key in it.",
  {
    head: "The chain's head; null when the user has no chain.",
    links:
      "States after `afterVersion`, oldest first, at most 64. Read again from the last version until it reaches `head`.",
  },
);

describeSchema(
  UserDeviceKeysResponseSchema,
  "The head state's key envelopes and sealed keyring, for the user's own devices.",
  {
    head: "The state these artifacts belong to.",
    keyEnvelopes: "One envelope per active device and one for recovery.",
    sealedUserKeyring: "Null at key epoch 1.",
  },
);

describeSchema(
  UserDeviceStateErrorResponseSchema,
  "A refused device state commit.",
  {
    code: "`user_device_state_conflict` when the state does not extend the current head, `user_device_state_unauthorized` when its signer may not make it, `user_device_state_invalid` otherwise.",
    error: "A human-readable reason.",
  },
);
