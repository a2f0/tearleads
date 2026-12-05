import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES } from "@tearleads/validators/util";
import { KeyingVerificationError } from "../core/verificationError";
import {
  openDevicePairingDescriptor,
  sealDevicePairingDescriptor,
} from "./devicePairingDescriptor";
import { advanceUserDeviceChain } from "./userDeviceChain";
import {
  decodeUserDeviceDescriptor,
  encodeUserDeviceDescriptor,
  normalizeUserDeviceDescriptor,
  openUserDeviceDescriptor,
  sealUserDeviceDescriptor,
  USER_DEVICE_PLATFORMS,
  type UserDeviceDescriptor,
} from "./userDeviceDescriptor";
import {
  normalizeUnsignedUserDeviceState,
  signUserDeviceState,
  toUnsignedUserDeviceState,
} from "./userDeviceState";
import {
  createRotatedUserDeviceChain,
  FIXTURE_DEVICE_DESCRIPTOR,
  refusalCodeOf,
} from "./userDeviceState.testFixtures";
import {
  createUserKeyEpochSecret,
  deriveUserDeviceDescriptorKey,
  deriveUserDeviceLabelKey,
} from "./userKeyEpoch";

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof KeyingVerificationError) return error.code;
    throw error;
  }
  return "accepted";
}

test("a descriptor names a known platform and a bounded operating system", () => {
  for (const platform of USER_DEVICE_PLATFORMS) {
    expect(normalizeUserDeviceDescriptor({ platform, os: null })).toEqual({
      platform,
      os: null,
    });
  }
  const cases: Array<[string, unknown, string]> = [
    ["a full descriptor", { platform: "ios", os: "iOS 19.1" }, "accepted"],
    [
      "the longest name",
      { platform: "web", os: "x".repeat(MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES) },
      "accepted",
    ],
    [
      "a longer name",
      {
        platform: "web",
        os: "x".repeat(MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES + 1),
      },
      "invalid_shape",
    ],
    ["an unknown platform", { platform: "tv", os: null }, "invalid_shape"],
    ["an empty name", { platform: "web", os: "" }, "invalid_shape"],
    ["an untrimmed name", { platform: "web", os: " macOS" }, "invalid_shape"],
    ["a control character", { platform: "web", os: "a\nb" }, "invalid_shape"],
    ["a missing name", { platform: "web" }, "invalid_shape"],
    [
      "an extra field",
      { platform: "web", os: null, browser: "Safari" },
      "invalid_shape",
    ],
  ];
  for (const [name, value, code] of cases) {
    expect(
      `${name}: ${refusal(() => normalizeUserDeviceDescriptor(value))}`,
    ).toBe(`${name}: ${code}`);
  }
});

test("a descriptor encodes as canonical JSON and decodes only from it", () => {
  const descriptor: UserDeviceDescriptor = { platform: "ios", os: "iOS 19.1" };
  const encoded = encodeUserDeviceDescriptor(descriptor);
  expect(new TextDecoder().decode(encoded)).toBe(
    '{"os":"iOS 19.1","platform":"ios","version":1}',
  );
  expect(decodeUserDeviceDescriptor(encoded)).toEqual(descriptor);

  const decode = (text: string) =>
    decodeUserDeviceDescriptor(new TextEncoder().encode(text));
  expect(decode('{"platform":"ios","os":"iOS 19.1","version":1}')).toBeNull();
  expect(decode('{"os":"iOS 19.1","platform":"ios","version":2}')).toBeNull();
  expect(decode('{"os":null,"platform":"tv","version":1}')).toBeNull();
  expect(decode("not json")).toBeNull();
  expect(decodeUserDeviceDescriptor(new Uint8Array([0xff]))).toBeNull();
  // Escapes count against the encoded bound, not only the name's own bytes.
  expect(
    refusal(() =>
      encodeUserDeviceDescriptor({
        platform: "web",
        os: '"'.repeat(MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES),
      }),
    ),
  ).toBe("invalid_shape");
});

test("the descriptor key is independent of the label key", () => {
  const secret = createUserKeyEpochSecret();
  expect(deriveUserDeviceDescriptorKey(secret)).not.toEqual(
    deriveUserDeviceLabelKey(secret),
  );
});

test("a descriptor re-seals across a key epoch and opens only there", async () => {
  const { chain, laptop, previous, rotated } =
    await createRotatedUserDeviceChain();
  const descriptorOf = (progress: typeof previous) =>
    progress.head.devices.find((device) => device.deviceId === laptop.deviceId)
      ?.encryptedDescriptor ?? "";
  const open = (
    encryptedDescriptor: string,
    epoch: number,
    deviceId = laptop.deviceId,
  ) =>
    openUserDeviceDescriptor({
      secret: chain.secrets[epoch - 1] ?? new Uint8Array(),
      userId: chain.identity.userId,
      deviceId,
      encryptedDescriptor,
    });

  expect(descriptorOf(rotated.progress)).not.toBe(descriptorOf(previous));
  expect(await open(descriptorOf(previous), 1)).toEqual(
    FIXTURE_DEVICE_DESCRIPTOR,
  );
  expect(await open(descriptorOf(rotated.progress), 2)).toEqual(
    FIXTURE_DEVICE_DESCRIPTOR,
  );
  expect(await refusalCodeOf(open(descriptorOf(rotated.progress), 1))).toBe(
    "hash_mismatch",
  );
  expect(
    await refusalCodeOf(
      open(descriptorOf(rotated.progress), 2, crypto.randomUUID()),
    ),
  ).toBe("hash_mismatch");
  // A label sealed for the same device does not open as its descriptor.
  const label = rotated.progress.head.devices.find(
    (device) => device.deviceId === laptop.deviceId,
  )?.encryptedLabel;
  expect(await refusalCodeOf(open(label ?? "", 2))).toBe("hash_mismatch");
  expect(await refusalCodeOf(open("not sealed", 2))).toBe("invalid_shape");
});

test("a descriptor that does not open cannot block removing its writer", async () => {
  const { chain, laptop, phone, rotated } =
    await createRotatedUserDeviceChain();
  const { head } = rotated.progress;
  const garbage = bytesToBase64(crypto.getRandomValues(new Uint8Array(40)));
  const defaced = await signUserDeviceState(
    {
      ...head,
      version: head.version + 1,
      prevStateHash: rotated.progress.stateHashes.at(-1) ?? null,
      devices: head.devices.map((device) =>
        device.deviceId === laptop.deviceId
          ? { ...device, encryptedDescriptor: garbage }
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
      encryptedDescriptor: null,
    }),
  ]);
});

test("a state names a sealed descriptor or null for every device", async () => {
  const { rotated } = await createRotatedUserDeviceChain();
  const unsigned = toUnsignedUserDeviceState(rotated.bundle.link.state);
  const [first, ...rest] = unsigned.devices;
  if (!first) throw new Error("missing device");
  const { encryptedDescriptor: _omitted, ...withoutDescriptor } = first;
  const withFirst = (device: unknown) => ({
    ...unsigned,
    devices: [device, ...rest],
  });
  const cases: Array<[string, unknown, string]> = [
    ["the authored state", unsigned, "accepted"],
    [
      "no descriptor",
      withFirst({ ...first, encryptedDescriptor: null }),
      "accepted",
    ],
    ["a missing descriptor", withFirst(withoutDescriptor), "invalid_shape"],
    [
      "an unsealed descriptor",
      withFirst({ ...first, encryptedDescriptor: "d2Vi" }),
      "invalid_shape",
    ],
    [
      "an oversized descriptor",
      withFirst({
        ...first,
        encryptedDescriptor: bytesToBase64(new Uint8Array(157)),
      }),
      "invalid_shape",
    ],
  ];
  for (const [name, value, code] of cases) {
    expect(
      `${name}: ${refusal(() => normalizeUnsignedUserDeviceState(value))}`,
    ).toBe(`${name}: ${code}`);
  }
});

test("a pairing descriptor opens only under its nonce and device", async () => {
  const pairingNonceHex = "0123456789abcdef0123456789abcdef";
  const deviceId = crypto.randomUUID();
  const descriptor: UserDeviceDescriptor = {
    platform: "android",
    os: "Android 16",
  };
  const sealedDescriptor = await sealDevicePairingDescriptor({
    pairingNonceHex,
    deviceId,
    descriptor,
  });

  expect(
    await openDevicePairingDescriptor({
      pairingNonceHex,
      deviceId,
      sealedDescriptor,
    }),
  ).toEqual(descriptor);
  expect(
    await refusalCodeOf(
      openDevicePairingDescriptor({
        pairingNonceHex: "f".repeat(32),
        deviceId,
        sealedDescriptor,
      }),
    ),
  ).toBe("hash_mismatch");
  expect(
    await refusalCodeOf(
      openDevicePairingDescriptor({
        pairingNonceHex,
        deviceId: crypto.randomUUID(),
        sealedDescriptor,
      }),
    ),
  ).toBe("hash_mismatch");
  expect(
    await refusalCodeOf(
      openDevicePairingDescriptor({
        pairingNonceHex: "not hex",
        deviceId,
        sealedDescriptor,
      }),
    ),
  ).toBe("invalid_shape");
  expect(
    await refusalCodeOf(
      sealUserDeviceDescriptor({
        secret: createUserKeyEpochSecret(),
        userId: crypto.randomUUID(),
        deviceId,
        descriptor: { platform: "web", os: "" },
      }),
    ),
  ).toBe("invalid_shape");
});
