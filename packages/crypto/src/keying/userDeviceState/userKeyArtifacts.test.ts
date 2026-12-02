import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_DEVICE_LABEL_BYTES,
  MAX_USER_DEVICES,
} from "@tearleads/validators/util";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { KeyingVerificationError } from "../index";
import { advanceUserDeviceChain } from "./userDeviceChain";
import { openUserDeviceLabel, sealUserDeviceLabel } from "./userDeviceLabel";
import { signUserDeviceState } from "./userDeviceState";
import {
  createRotatedUserDeviceChain,
  createUserDevices,
  createUserRoot,
  flipLastBase64Byte,
  refusalCodeOf,
} from "./userDeviceState.testFixtures";
import { verifyUserDeviceStateBundle } from "./userDeviceStateBundle";
import {
  computeUserKeyEnvelopesHash,
  normalizeUserKeyEnvelopes,
  unwrapUserKeyEpochSecret,
  wrapUserKeyEpochSecret,
} from "./userKeyEnvelopes";
import {
  createUserKeyEpochSecret,
  deriveUserDeviceLabelKey,
  deriveUserEncryptionKeyPair,
  deriveUserKeyringSealKey,
} from "./userKeyEpoch";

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
  const { chain, laptop, phone, rotated } =
    await createRotatedUserDeviceChain();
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
    refusalCodeOf(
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
          ? { ...envelope, wrappedKey: flipLastBase64Byte(envelope.wrappedKey) }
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

test("wrapping refuses a recipient key that cannot be wrapped to", async () => {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const malformed = phone.encapsulationKeyPair.publicKey.slice();
  malformed.fill(0xff, 0, 2);
  const wrap = (phoneKey: Uint8Array) =>
    refusalCodeOf(
      wrapUserKeyEpochSecret({
        secret: createUserKeyEpochSecret(),
        devices: [
          {
            deviceId: laptop.deviceId,
            encapsulationPublicKey: laptop.encapsulationKeyPair.publicKey,
          },
          { deviceId: phone.deviceId, encapsulationPublicKey: phoneKey },
        ],
        rootRecoveryPublicKey: createUserRoot().identity.rootRecoveryPublicKey,
      }),
    );

  expect(await wrap(phone.encapsulationKeyPair.publicKey)).toBe("accepted");
  expect(await wrap(malformed)).toBe("invalid_shape");
  expect(await wrap(new Uint8Array(12))).toBe("invalid_shape");
  expect(await wrap(laptop.encapsulationKeyPair.publicKey)).toBe(
    "duplicate_entry",
  );
});

test("an envelope set is refused unless it is exactly canonical", async () => {
  const { rotated } = await createRotatedUserDeviceChain();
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
  expect(
    refusal(Array.from({ length: MAX_USER_DEVICES + 2 }, () => recovery)),
  ).toBe("invalid_shape");
});

test("a bundle's envelopes must cover exactly the active devices", async () => {
  const { chain, previous, rotated } = await createRotatedUserDeviceChain();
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
    await refusalCodeOf(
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
    await refusalCodeOf(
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

test("a rotation re-seals device labels under the new key epoch", async () => {
  const { chain, laptop, previous, rotated } =
    await createRotatedUserDeviceChain();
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
  expect(await refusalCodeOf(open(labelOf(rotated.progress), 1))).toBe(
    "hash_mismatch",
  );
  expect(
    await refusalCodeOf(
      open(labelOf(rotated.progress), 2, crypto.randomUUID()),
    ),
  ).toBe("hash_mismatch");
  expect(await refusalCodeOf(open("not a sealed label", 2))).toBe(
    "invalid_shape",
  );
  expect(
    await refusalCodeOf(
      openUserDeviceLabel({
        secret: new Uint8Array(8),
        userId: chain.identity.userId,
        deviceId: laptop.deviceId,
        encryptedLabel: labelOf(rotated.progress),
      }),
    ),
  ).toBe("invalid_shape");

  const seal = (text: string) =>
    refusalCodeOf(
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

test("a label that does not open cannot block removing its writer", async () => {
  const { chain, laptop, phone, rotated } =
    await createRotatedUserDeviceChain();
  const { head } = rotated.progress;
  // The phone, compromised, overwrites the laptop's label with bytes of a
  // valid shape that open under no key.
  const garbage = bytesToBase64(crypto.getRandomValues(new Uint8Array(40)));
  const defaced = await signUserDeviceState(
    {
      ...head,
      version: head.version + 1,
      prevStateHash: rotated.progress.stateHashes.at(-1) ?? null,
      devices: head.devices.map((device) =>
        device.deviceId === laptop.deviceId
          ? { ...device, encryptedLabel: garbage }
          : device,
      ),
      signerDeviceId: phone.deviceId,
      signerKeyFingerprint:
        head.devices.find((device) => device.deviceId === phone.deviceId)
          ?.signingKeyFingerprint ?? "",
    },
    phone.signingKeyPair.signingPrivateKey,
  );
  const accepted = await advanceUserDeviceChain({
    identity: chain.identity,
    progress: rotated.progress,
    link: {
      state: defaced,
      addedDeviceKeys: [],
      userEncryptionPublicKey: null,
    },
  });
  if (!accepted.ok) throw accepted.error;
  chain.progress = accepted.value;

  const revoked = await chain.apply({ remove: [phone], signer: laptop });
  expect(revoked.progress.head.devices).toEqual([
    expect.objectContaining({
      deviceId: laptop.deviceId,
      encryptedLabel: null,
    }),
  ]);
});
