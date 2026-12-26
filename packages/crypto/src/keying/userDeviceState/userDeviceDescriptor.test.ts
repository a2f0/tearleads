import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bytesToBase64 } from "@tearleads/encoding";
import { MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES } from "@tearleads/validators/util";
import { serializeKeyingCanonicalJson } from "../core/canonical";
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
  userDeviceDescriptorRefusal,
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
import { authorUserDeviceState } from "./userDeviceStateAuthoring";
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
    ["a C1 control", { platform: "web", os: "a\u0085b" }, "invalid_shape"],
    ["a bidi override", { platform: "web", os: "a\u202eb" }, "invalid_shape"],
    ["a bidi isolate", { platform: "web", os: "a\u2066b" }, "invalid_shape"],
    [
      "a zero-width space",
      { platform: "web", os: "a\u200bb" },
      "invalid_shape",
    ],
    [
      "a zero-width joiner",
      { platform: "web", os: "a\u200db" },
      "invalid_shape",
    ],
    [
      "a byte order mark",
      { platform: "web", os: "\ufeffmacOS" },
      "invalid_shape",
    ],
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

test("a refusal says why the descriptor cannot seal", () => {
  const refusalOf = (os: string | null, platform = "desktop") =>
    userDeviceDescriptorRefusal({ os, platform });
  expect(refusalOf("macOS 26")).toBeNull();
  expect(refusalOf(null)).toBeNull();
  expect(refusalOf(null, "tv")).toBe("unsupported_platform");
  expect(refusalOf("")).toBe("os_not_plain_text");
  expect(refusalOf(" macOS")).toBe("os_not_plain_text");
  expect(refusalOf("mac\u202eOS")).toBe("os_not_plain_text");
  // Thirty CJK characters are 30 UTF-16 code units but 90 UTF-8 bytes.
  expect(refusalOf("\u6f22".repeat(30))).toBe("too_long");
  expect(refusalOf("\u6f22".repeat(21))).toBeNull();
  // Escapes count against the encoded bound, not only the name's own bytes.
  expect(refusalOf('"'.repeat(MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES))).toBe(
    "too_long",
  );
});

/** Every range of code points `pattern` matches, outside the surrogates. */
function matchedRanges(pattern: RegExp): number[][] {
  const ranges: number[][] = [];
  let start: number | null = null;
  for (let code = 0; code <= 0x110000; code += 1) {
    const matches =
      code <= 0x10ffff &&
      (code < 0xd800 || code > 0xdfff) &&
      pattern.test(String.fromCodePoint(code));
    if (matches && start === null) start = code;
    if (!matches && start !== null) {
      ranges.push([start, code - 1]);
      start = null;
    }
  }
  return ranges;
}

test("an operating system name refuses exactly the control and format characters", () => {
  const refused = /^[\p{Cc}\p{Cf}]$/u;
  // Control and format characters sit in planes 0, 1, and 14 only; the next
  // test still reads every plane for format characters.
  const planes = [
    [0, 0x3ffff],
    [0xe0000, 0xeffff],
  ] as const;
  for (const code of planes.flatMap(([low, high]) =>
    Array.from({ length: high - low + 1 }, (_, offset) => low + offset),
  )) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const character = String.fromCodePoint(code);
    const os = `a${character}b`;
    const expected = refused.test(character) ? "os_not_plain_text" : null;
    const actual = userDeviceDescriptorRefusal({ os, platform: "cli" });
    if (actual !== expected) {
      expect(`U+${code.toString(16)}: ${actual}`).toBe(
        `U+${code.toString(16)}: ${expected}`,
      );
    }
  }
});

test("the Rust engine lists the same format characters", () => {
  // `tearleads-engine` refuses names with its own copy of the table; read
  // here so a copy that drifts from this runtime's Unicode fails.
  const source = readFileSync(
    resolve(
      import.meta.dir,
      "../../../../core/crates/tearleads-engine/src/auth/device_keys.rs",
    ),
    "utf8",
  );
  const table = /const FORMAT_CHAR_RANGES[^=]*= &\[([^\]]*)\];/.exec(source);
  const listed = [
    ...(table?.[1] ?? "").matchAll(
      /\('\\u\{([0-9a-f]+)\}', '\\u\{([0-9a-f]+)\}'\)/g,
    ),
  ].map(([, low, high]) => [
    Number.parseInt(low ?? "", 16),
    Number.parseInt(high ?? "", 16),
  ]);
  expect(listed).toEqual(matchedRanges(/^\p{Cf}$/u));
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
  expect(decode('{"os":"\\u0069OS","platform":"ios","version":1}')).toBeNull();
  expect(decode('{"os":null,"platform":"tv","version":1}')).toBeNull();
  expect(decode("not json")).toBeNull();
  expect(decodeUserDeviceDescriptor(new Uint8Array([0xff]))).toBeNull();
  for (const sample of [
    { platform: "web", os: null },
    { platform: "desktop", os: 'macOS "26" \\ arm64' },
    { platform: "android", os: "Android 16 \u6f22 \u{1f680}" },
    { platform: "cli", os: "Linux 6.12" },
    { platform: "ios", os: "iOS 19.1" },
  ] as const) {
    const encodedSample = new TextDecoder().decode(
      encodeUserDeviceDescriptor(sample),
    );
    expect(encodedSample).toBe(
      serializeKeyingCanonicalJson({
        version: 1,
        platform: sample.platform,
        os: sample.os,
      }),
    );
    expect(decode(encodedSample)).toEqual(sample);
  }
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
  // Any active device may rewrite another's descriptor, as with a label, and
  // the verifier sees only ciphertext, so the phone's garbage is accepted.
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

test("any active device may rewrite or clear another's descriptor", async () => {
  const { chain, laptop, phone } = await createRotatedUserDeviceChain();
  const describe = (
    updates: Readonly<Record<string, UserDeviceDescriptor | null>>,
  ) =>
    authorUserDeviceState({
      addDevices: [],
      identity: chain.identity,
      keyEpochSecrets: chain.secrets,
      progress: chain.verified,
      removeDeviceIds: [],
      signedAt: chain.nextSignedAt(),
      signer: chain.signerFor(phone),
      updateDeviceDescriptors: updates,
    });
  const laptopEntry = (head: typeof chain.verified.head) =>
    head.devices.find((device) => device.deviceId === laptop.deviceId);
  const before = laptopEntry(chain.verified.head);

  const corrected = await describe({
    [laptop.deviceId]: { platform: "ios", os: "iPadOS 19" },
  });
  const after = laptopEntry(corrected.progress.head);
  expect(
    await openUserDeviceDescriptor({
      deviceId: laptop.deviceId,
      encryptedDescriptor: after?.encryptedDescriptor ?? "",
      secret: chain.secrets.at(-1) ?? new Uint8Array(),
      userId: chain.identity.userId,
    }),
  ).toEqual({ platform: "ios", os: "iPadOS 19" });
  // Only the descriptor changes: the label is carried as it was.
  expect(after?.encryptedLabel).toBe(before?.encryptedLabel ?? "");
  chain.progress = corrected.progress;
  chain.bundles.push(corrected.bundle);

  const cleared = await describe({ [laptop.deviceId]: null });
  expect(laptopEntry(cleared.progress.head)?.encryptedDescriptor).toBeNull();

  expect(
    await refusalCodeOf(
      describe({ [crypto.randomUUID()]: FIXTURE_DEVICE_DESCRIPTOR }),
    ),
  ).toBe("missing_dependency");
  expect(
    await refusalCodeOf(
      describe({ [laptop.deviceId]: { platform: "web", os: "a\u202eb" } }),
    ),
  ).toBe("invalid_shape");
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
