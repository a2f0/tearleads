import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_DEVICE_LABEL_BYTES,
  sealedUserKeyringBytes,
} from "@tearleads/validators/util";
import { hexToBytes } from "../../primitives/hex";
import { encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { KeyingVerificationError } from "../index";
import { openUserDeviceLabel, sealUserDeviceLabel } from "./userDeviceLabel";
import {
  createUserDevices,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import { verifyUserDeviceStateBundle } from "./userDeviceStateBundle";
import {
  computeUserKeyEnvelopesHash,
  normalizeUserKeyEnvelopes,
  unwrapUserKeyEpochSecret,
  wrapUserKeyEpochSecret,
} from "./userKeyEnvelopes";
import {
  computeUserEncryptionKeyFingerprint,
  createUserKeyEpochSecret,
  deriveUserDeviceLabelKey,
  deriveUserEncryptionKeyPair,
  deriveUserKeyringSealKey,
} from "./userKeyEpoch";
import {
  assertSealedUserKeyringMatchesState,
  computeSealedUserKeyringHash,
  normalizeSealedUserKeyring,
  openUserKeyring,
  sealUserKeyring,
} from "./userKeyring";

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  if (error instanceof KeyingVerificationError) return error.code;
  return error === null ? "accepted" : "other";
}

function flipLastByte(value: string): string {
  const bytes = base64ToBytes(value);
  bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
  return bytesToBase64(bytes);
}

async function rotatedChain() {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop, phone);
  const previous = chain.verified;
  const rotated = await chain.apply({ rotate: true, signer: laptop });
  return { chain, laptop, phone, previous, rotated };
}

test("one key epoch secret derives independent keys", () => {
  const secret = createUserKeyEpochSecret();
  const other = createUserKeyEpochSecret();

  expect(deriveUserEncryptionKeyPair(secret)).toEqual(
    deriveUserEncryptionKeyPair(secret),
  );
  expect(deriveUserEncryptionKeyPair(secret).publicKey).not.toEqual(
    deriveUserEncryptionKeyPair(other).publicKey,
  );
  expect(deriveUserKeyringSealKey(secret)).not.toEqual(
    deriveUserDeviceLabelKey(secret),
  );
  expect(() => deriveUserKeyringSealKey(new Uint8Array(31))).toThrow(
    "32 bytes",
  );
});

test("envelopes wrap the epoch to each device and the recovery key", async () => {
  const { chain, laptop, phone, rotated } = await rotatedChain();
  const { head } = rotated.progress;
  const envelopes = rotated.keyEnvelopes;

  expect(envelopes.map((envelope) => envelope.recipientKind)).toEqual([
    "device",
    "device",
    "recovery",
  ]);
  expect(await computeUserKeyEnvelopesHash([...envelopes].reverse())).toBe(
    head.keyEnvelopesHash,
  );
  const unwrap = (
    keyEnvelopes: unknown,
    deviceId: string | null = laptop.deviceId,
    secretKey = laptop.encapsulationKeyPair.secretKey,
  ) =>
    codeOf(
      unwrapUserKeyEpochSecret({
        state: head,
        keyEnvelopes,
        deviceId,
        secretKey,
      }),
    );

  expect(await unwrap(envelopes)).toBe("accepted");
  // An envelope set the state did not sign.
  expect(await unwrap(envelopes.slice(1))).toBe("hash_mismatch");
  expect(
    await unwrap(
      envelopes.map((envelope, index) =>
        index === 0
          ? { ...envelope, wrappedKey: flipLastByte(envelope.wrappedKey) }
          : envelope,
      ),
    ),
  ).toBe("hash_mismatch");
  // Another device's secret key opens no envelope addressed to the laptop.
  expect(
    await unwrap(
      envelopes,
      laptop.deviceId,
      phone.encapsulationKeyPair.secretKey,
    ),
  ).toBe("object_mismatch");
  expect(
    await unwrap(envelopes, null, chain.root.rootRecoveryKeyPair.secretKey),
  ).toBe("accepted");
});

test("an envelope set is refused unless it is exactly canonical", async () => {
  const { rotated } = await rotatedChain();
  const [first, second, recovery] = rotated.keyEnvelopes;
  if (!first || !second || !recovery) throw new Error("missing envelope");
  const refusal = (value: unknown) => {
    try {
      normalizeUserKeyEnvelopes(value);
    } catch (error) {
      if (error instanceof KeyingVerificationError) return error.code;
      throw error;
    }
    return "accepted";
  };

  expect(refusal([first, second, recovery])).toBe("accepted");
  expect(refusal({})).toBe("invalid_shape");
  expect(refusal([first, second])).toBe("missing_dependency");
  expect(refusal([first, first, recovery])).toBe("duplicate_entry");
  expect(refusal([first, recovery, recovery])).toBe("duplicate_entry");
  expect(refusal([{ ...first, recipientKind: "group" }, recovery])).toBe(
    "invalid_domain",
  );
  expect(refusal([{ ...first, deviceId: null }, recovery])).toBe(
    "invalid_shape",
  );
  expect(refusal([first, { ...recovery, deviceId: first.deviceId }])).toBe(
    "invalid_shape",
  );
  expect(
    refusal([{ ...first, wrappedKey: first.kemCipherText }, recovery]),
  ).toBe("invalid_shape");
  expect(refusal([{ ...first, extra: 1 }, recovery])).toBe("invalid_shape");
});

test("a bundle's envelopes must cover exactly the active devices", async () => {
  const { chain, previous, rotated } = await rotatedChain();
  const verify = (change: object) =>
    verifyUserDeviceStateBundle({
      identity: chain.identity,
      progress: previous,
      bundle: { ...rotated.bundle, ...change },
    });

  expect((await verify({})).ok).toBe(true);
  expectVerificationError(
    await verify({ keyEnvelopes: rotated.keyEnvelopes.slice(1) }),
    "hash_mismatch",
  );
  expectVerificationError(
    await verify({ sealedUserKeyring: null }),
    "missing_dependency",
  );
  expectVerificationError(await verify({ extra: true }), "invalid_shape");

  // Envelopes a state does sign must still wrap to every active device: a
  // set that leaves one out is refused whatever the state's hash says.
  const { head } = rotated.progress;
  const partial = rotated.keyEnvelopes.slice(1);
  const forged = {
    ...head,
    keyEnvelopesHash: await computeUserKeyEnvelopesHash(partial),
  };
  expect(
    await codeOf(
      unwrapUserKeyEpochSecret({
        state: forged,
        keyEnvelopes: partial,
        deviceId: null,
        secretKey: chain.root.rootRecoveryKeyPair.secretKey,
      }),
    ),
  ).toBe("object_mismatch");

  // Envelopes for the right recipients that wrap some other secret open, and
  // are then refused: the secret does not derive the key the state names.
  const [laptopDevice, phoneDevice] = rotated.progress.devices;
  if (!laptopDevice || !phoneDevice) throw new Error("missing device");
  const substituted = await wrapUserKeyEpochSecret({
    secret: createUserKeyEpochSecret(),
    devices: [laptopDevice, phoneDevice].map((device) => ({
      deviceId: device.deviceId,
      encapsulationPublicKey: base64ToBytes(device.encapsulationPublicKey),
    })),
    rootRecoveryPublicKey: chain.identity.rootRecoveryPublicKey,
  });
  expect(
    await codeOf(
      unwrapUserKeyEpochSecret({
        state: {
          ...head,
          keyEnvelopesHash: await computeUserKeyEnvelopesHash(substituted),
        },
        keyEnvelopes: substituted,
        deviceId: null,
        secretKey: chain.root.rootRecoveryKeyPair.secretKey,
      }),
    ),
  ).toBe("hash_mismatch");
});

test("the keyring seals every predecessor epoch at an exact length", async () => {
  const userId = crypto.randomUUID();
  const secrets = Array.from({ length: 4 }, createUserKeyEpochSecret);
  const currentSecret = secrets[3] ?? new Uint8Array();
  const predecessorSecrets = secrets.slice(0, 3);
  const keyring = await sealUserKeyring({
    userId,
    currentSecret,
    predecessorSecrets,
  });

  expect(keyring.keyEpoch).toBe(4);
  expect(base64ToBytes(keyring.sealed).byteLength).toBe(
    sealedUserKeyringBytes(4),
  );
  const entries = await openUserKeyring({ keyring, currentSecret });
  expect(entries.map((entry) => entry.keyEpoch)).toEqual([1, 2, 3]);
  expect(entries.map((entry) => entry.secret)).toEqual(predecessorSecrets);
  expect(entries[1]?.userEncryptionKeyFingerprint).toBe(
    await computeUserEncryptionKeyFingerprint(secrets[1] ?? new Uint8Array()),
  );

  const open = (value: unknown, secret = currentSecret) =>
    codeOf(openUserKeyring({ keyring: value, currentSecret: secret }));
  expect(await open(keyring, secrets[0])).toBe("object_mismatch");
  // The associated data binds the user and the key epoch.
  expect(await open({ ...keyring, userId: crypto.randomUUID() })).toBe(
    "hash_mismatch",
  );
  expect(await open({ ...keyring, sealed: flipLastByte(keyring.sealed) })).toBe(
    "hash_mismatch",
  );
  // A keyring claiming another epoch has the wrong length for it.
  expect(await open({ ...keyring, keyEpoch: 3 })).toBe("invalid_shape");
  expect(await open({ ...keyring, keyEpoch: 1 })).toBe("invalid_shape");
  expect(await open({ ...keyring, sealingSuite: "v2" })).toBe("invalid_domain");
  expect(await open({ ...keyring, extra: 1 })).toBe("invalid_shape");
  expect(await computeSealedUserKeyringHash(keyring)).not.toBe(
    await computeSealedUserKeyringHash({
      ...normalizeSealedUserKeyring(keyring),
      iv: bytesToBase64(new Uint8Array(12)),
    }),
  );

  expect(
    await codeOf(
      sealUserKeyring({
        userId,
        currentSecret,
        predecessorSecrets: [...predecessorSecrets.slice(0, 2), currentSecret],
      }),
    ),
  ).toBe("key_epoch_reuse");
});

test("a bundle's keyring is the one its state signs", async () => {
  const { chain, previous, rotated } = await rotatedChain();
  const keyring = rotated.sealedUserKeyring;
  if (!keyring) throw new Error("missing keyring");
  const resealed = await sealUserKeyring({
    userId: chain.identity.userId,
    currentSecret: chain.secrets[1] ?? new Uint8Array(),
    predecessorSecrets: chain.secrets.slice(0, 1),
  });

  // Same contents, sealed again under a fresh IV: not what the state signed.
  expectVerificationError(
    await verifyUserDeviceStateBundle({
      identity: chain.identity,
      progress: previous,
      bundle: { ...rotated.bundle, sealedUserKeyring: resealed },
    }),
    "hash_mismatch",
  );
  // A keyring the state signs, but sealed for another user or key epoch.
  const { head } = rotated.progress;
  for (const foreign of [
    await sealUserKeyring({
      userId: crypto.randomUUID(),
      currentSecret: chain.secrets[1] ?? new Uint8Array(),
      predecessorSecrets: chain.secrets.slice(0, 1),
    }),
    await sealUserKeyring({
      userId: chain.identity.userId,
      currentSecret: createUserKeyEpochSecret(),
      predecessorSecrets: chain.secrets.slice(0, 1),
    }),
    await sealUserKeyring({
      userId: chain.identity.userId,
      currentSecret: chain.secrets[1] ?? new Uint8Array(),
      predecessorSecrets: [
        createUserKeyEpochSecret(),
        ...chain.secrets.slice(0, 1),
      ],
    }),
  ]) {
    expect(
      await codeOf(
        assertSealedUserKeyringMatchesState(
          {
            ...head,
            sealedUserKeyringHash: await computeSealedUserKeyringHash(foreign),
          },
          foreign,
        ),
      ),
    ).toBe("object_mismatch");
  }
  expect(await codeOf(assertSealedUserKeyringMatchesState(head, keyring))).toBe(
    "accepted",
  );
  // A keyring for genesis, which commits to none.
  const genesis = chain.bundles[0];
  if (!genesis) throw new Error("missing genesis");
  expectVerificationError(
    await verifyUserDeviceStateBundle({
      identity: chain.identity,
      progress: null,
      bundle: { ...genesis, sealedUserKeyring: keyring },
    }),
    "missing_dependency",
  );
});

test("a rotation re-seals device labels under the new key epoch", async () => {
  const { chain, laptop, previous, rotated } = await rotatedChain();
  const labelOf = (progress: typeof previous) =>
    progress.head.devices.find((device) => device.deviceId === laptop.deviceId)
      ?.encryptedLabel ?? "";
  const open = (
    encryptedLabel: string,
    epoch: number,
    deviceId = laptop.deviceId,
  ) =>
    openUserDeviceLabel({
      secret: chain.secrets[epoch - 1] ?? new Uint8Array(),
      userId: chain.identity.userId,
      deviceId,
      encryptedLabel,
    });
  const label = `device ${laptop.deviceId.slice(0, 8)}`;

  expect(labelOf(rotated.progress)).not.toBe(labelOf(previous));
  expect(await open(labelOf(previous), 1)).toBe(label);
  expect(await open(labelOf(rotated.progress), 2)).toBe(label);
  // The old epoch cannot read the new label, nor one device another's.
  expect(await open(labelOf(rotated.progress), 1).catch(() => null)).toBeNull();
  expect(
    await open(labelOf(rotated.progress), 2, crypto.randomUUID()).catch(
      () => null,
    ),
  ).toBeNull();

  const seal = (text: string) =>
    codeOf(
      sealUserDeviceLabel({
        secret: chain.secrets[0] ?? new Uint8Array(),
        userId: chain.identity.userId,
        deviceId: laptop.deviceId,
        label: text,
      }),
    );
  expect(await seal("x".repeat(MAX_USER_DEVICE_LABEL_BYTES))).toBe("accepted");
  expect(await seal("x".repeat(MAX_USER_DEVICE_LABEL_BYTES + 1))).toBe(
    "invalid_shape",
  );
  expect(await seal("")).toBe("invalid_shape");
});

test("a keyring entry must derive the user encryption key it names", async () => {
  const userId = crypto.randomUUID();
  const currentSecret = createUserKeyEpochSecret();
  const predecessor = createUserKeyEpochSecret();
  const honest = await sealUserKeyring({
    userId,
    currentSecret,
    predecessorSecrets: [predecessor],
  });
  // What a dishonest device could seal: a well-formed keyring whose one entry
  // names the real predecessor key but carries another secret.
  const plaintext = new Uint8Array(8 + 64);
  const view = new DataView(plaintext.buffer);
  view.setUint32(0, 1);
  view.setUint32(4, 1);
  plaintext.set(
    hexToBytes(await computeUserEncryptionKeyFingerprint(predecessor)),
    8,
  );
  plaintext.set(createUserKeyEpochSecret(), 40);
  const forged = await encryptWithDek(
    plaintext,
    deriveUserKeyringSealKey(currentSecret),
    new TextEncoder().encode(
      serializeKeyingCanonicalJson({
        domain: "tearleads.user-keyring.aad",
        payload: {
          version: 1,
          sealingSuite: honest.sealingSuite,
          userId,
          keyEpoch: 2,
          userEncryptionKeyFingerprint: honest.userEncryptionKeyFingerprint,
        },
      }),
    ),
  );

  expect(
    await codeOf(
      openUserKeyring({
        keyring: {
          ...honest,
          iv: bytesToBase64(forged.iv),
          sealed: bytesToBase64(forged.ciphertext),
        },
        currentSecret,
      }),
    ),
  ).toBe("hash_mismatch");
  expect(
    await codeOf(openUserKeyring({ keyring: honest, currentSecret })),
  ).toBe("accepted");
});
