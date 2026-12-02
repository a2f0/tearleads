import { expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_DEVICE_STATE_VERSION,
  MAX_USER_DEVICES,
  MAX_USER_KEY_EPOCH,
} from "@tearleads/validators/util";
import { generateUserDeviceKeys } from "../../identity/userDeviceKeys";
import { toFingerprint } from "../../primitives/fingerprint";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { KeyingVerificationError } from "../index";
import { advanceUserDeviceChain } from "./userDeviceChain";
import {
  assertUserDeviceStateSignature,
  computeUserDeviceStateHash,
  normalizeSignedUserDeviceState,
  normalizeUnsignedUserDeviceState,
  signUserDeviceState,
  toUnsignedUserDeviceState,
} from "./userDeviceState";
import {
  createUserDevices,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import type {
  SignedUserDeviceState,
  UnsignedUserDeviceState,
} from "./userDeviceStateTypes";

const OTHER_HASH = "b".repeat(64);

async function pairedState() {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  const genesis = chain.verified;
  const paired = await chain.apply({ add: [phone], signer: laptop });
  return { chain, genesis, laptop, paired, state: paired.bundle.link.state };
}

function refusal(value: unknown): string {
  try {
    normalizeUnsignedUserDeviceState(value);
  } catch (error) {
    if (error instanceof KeyingVerificationError) return error.code;
    throw error;
  }
  return "accepted";
}

test("the state hash ignores device order and the signature", async () => {
  const { state } = await pairedState();
  const unsigned = toUnsignedUserDeviceState(state);
  const hash = await computeUserDeviceStateHash(unsigned);

  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  expect(await computeUserDeviceStateHash(state)).toBe(hash);
  expect(
    await computeUserDeviceStateHash({
      ...unsigned,
      devices: [...unsigned.devices].reverse(),
    }),
  ).toBe(hash);
  expect(
    await computeUserDeviceStateHash({
      ...unsigned,
      signedAt: "2031-01-01T00:00:00.000Z",
    }),
  ).not.toBe(hash);
  expect(normalizeSignedUserDeviceState(state)).toEqual(state);
});

test("a state is refused unless every field is exactly canonical", async () => {
  const { state } = await pairedState();
  const unsigned = toUnsignedUserDeviceState(state);
  const [first, second] = unsigned.devices;
  if (!first || !second) throw new Error("missing device");
  const cases: [string, object, string][] = [
    ["an extra key", { ...unsigned, extra: 1 }, "invalid_shape"],
    ["a signed state", state, "invalid_shape"],
    ["another suite", { ...unsigned, suite: "v2" }, "invalid_domain"],
    [
      "an uppercase user id",
      { ...unsigned, userId: unsigned.userId.toUpperCase() },
      "invalid_shape",
    ],
    ["version zero", { ...unsigned, version: 0 }, "invalid_shape"],
    [
      "a version past the chain cap",
      { ...unsigned, version: MAX_USER_DEVICE_STATE_VERSION + 1 },
      "invalid_shape",
    ],
    [
      "a key epoch past its version",
      { ...unsigned, keyEpoch: 3, sealedUserKeyringHash: OTHER_HASH },
      "invalid_shape",
    ],
    [
      "a key epoch past the cap",
      {
        ...unsigned,
        version: MAX_USER_KEY_EPOCH + 1,
        keyEpoch: MAX_USER_KEY_EPOCH + 1,
        sealedUserKeyringHash: OTHER_HASH,
      },
      "invalid_shape",
    ],
    [
      "a successor with no predecessor hash",
      { ...unsigned, prevStateHash: null },
      "invalid_shape",
    ],
    [
      "a genesis with a predecessor hash",
      { ...unsigned, version: 1 },
      "invalid_shape",
    ],
    [
      "a keyring at key epoch 1",
      { ...unsigned, sealedUserKeyringHash: OTHER_HASH },
      "invalid_shape",
    ],
    [
      "no keyring past key epoch 1",
      { ...unsigned, keyEpoch: 2 },
      "invalid_shape",
    ],
    [
      "an unsupported signer kind",
      { ...unsigned, signerKind: "server" },
      "invalid_domain",
    ],
    [
      "a non-canonical timestamp",
      { ...unsigned, signedAt: "2026-01-01T00:00:00Z" },
      "invalid_shape",
    ],
    ["a short hash", { ...unsigned, keyEnvelopesHash: "abc" }, "hash_mismatch"],
    [
      "a duplicate device",
      { ...unsigned, devices: [first, first] },
      "duplicate_entry",
    ],
    [
      "two devices sharing a signing key",
      {
        ...unsigned,
        devices: [
          first,
          { ...second, signingKeyFingerprint: first.signingKeyFingerprint },
        ],
        signerKeyFingerprint: first.signingKeyFingerprint,
      },
      "duplicate_entry",
    ],
    [
      "a device holding the root signing key",
      {
        ...unsigned,
        devices: [
          first,
          {
            ...second,
            signingKeyFingerprint: unsigned.rootSigningKeyFingerprint,
          },
        ],
      },
      "duplicate_entry",
    ],
    [
      "a device holding the user encryption key",
      {
        ...unsigned,
        devices: [
          first,
          {
            ...second,
            encapsulationKeyFingerprint: unsigned.userEncryptionKeyFingerprint,
          },
        ],
      },
      "duplicate_entry",
    ],
    [
      "the recovery key as the user encryption key",
      {
        ...unsigned,
        userEncryptionKeyFingerprint: unsigned.rootRecoveryKeyFingerprint,
      },
      "duplicate_entry",
    ],
    [
      "a root signer under another key",
      {
        ...unsigned,
        signerKind: "root",
        signerDeviceId: null,
        signerKeyFingerprint: OTHER_HASH,
      },
      "signer_mismatch",
    ],
    [
      "a root signer naming a device",
      { ...unsigned, signerKind: "root" },
      "signer_mismatch",
    ],
    [
      "a device signer naming no device",
      { ...unsigned, signerDeviceId: null },
      "signer_mismatch",
    ],
    [
      "a device signer under the root key",
      { ...unsigned, signerKeyFingerprint: unsigned.rootSigningKeyFingerprint },
      "signer_mismatch",
    ],
    [
      "a departing signer under a remaining device's key",
      {
        ...unsigned,
        signerDeviceId: crypto.randomUUID(),
        signerKeyFingerprint: second.signingKeyFingerprint,
      },
      "signer_mismatch",
    ],
    [
      "a device signer under another entry's key",
      { ...unsigned, signerKeyFingerprint: OTHER_HASH },
      "signer_mismatch",
    ],
    [
      "too many devices",
      {
        ...unsigned,
        devices: Array.from({ length: MAX_USER_DEVICES + 1 }, () => first),
      },
      "invalid_shape",
    ],
    [
      "an unsealed label",
      {
        ...unsigned,
        devices: [{ ...first, encryptedLabel: "bGFwdG9w" }, second],
      },
      "invalid_shape",
    ],
    [
      "an oversized label",
      {
        ...unsigned,
        devices: [
          { ...first, encryptedLabel: bytesToBase64(new Uint8Array(157)) },
          second,
        ],
      },
      "invalid_shape",
    ],
    [
      "a non-canonical label",
      {
        ...unsigned,
        devices: [{ ...first, encryptedLabel: `${"A".repeat(42)}B=` }, second],
      },
      "invalid_shape",
    ],
  ];

  expect(refusal(unsigned)).toBe("accepted");
  for (const [name, value, code] of cases) {
    expect(`${name}: ${refusal(value)}`).toBe(`${name}: ${code}`);
  }
});

async function advanceWith(
  scene: Awaited<ReturnType<typeof pairedState>>,
  state: SignedUserDeviceState,
) {
  return advanceUserDeviceChain({
    identity: scene.chain.identity,
    progress: scene.genesis,
    link: { ...scene.paired.bundle.link, state },
  });
}

test("a state verifies only under the signature of the key it names", async () => {
  const scene = await pairedState();
  const { laptop, state } = scene;
  const unsigned: UnsignedUserDeviceState = toUnsignedUserDeviceState(state);

  expect((await advanceWith(scene, state)).ok).toBe(true);
  // Any signed field changed after signing.
  expectVerificationError(
    await advanceWith(scene, {
      ...state,
      signedAt: "2031-01-01T00:00:00.000Z",
      devices: state.devices.map((device) =>
        device.addedAt === state.signedAt
          ? { ...device, addedAt: "2031-01-01T00:00:00.000Z" }
          : device,
      ),
    }),
    "signature_mismatch",
  );
  // A signature that is not canonical base64 of the right size.
  expectVerificationError(
    await advanceWith(scene, { ...state, signature: `${state.signature} ` }),
    "signature_mismatch",
  );
  // Signed by a key other than the one the signer fields name.
  expectVerificationError(
    await advanceWith(
      scene,
      await signUserDeviceState(
        unsigned,
        generateUserDeviceKeys().signingKeyPair.signingPrivateKey,
      ),
    ),
    "signature_mismatch",
  );
  // The root's signature under device signer fields.
  expectVerificationError(
    await advanceWith(
      scene,
      await signUserDeviceState(
        unsigned,
        scene.chain.root.rootSigningKeyPair.signingPrivateKey,
      ),
    ),
    "signature_mismatch",
  );
  // Checked alone, a key the signer fields do not name is refused as such,
  // before its signature is tried.
  const wrongKey = await assertUserDeviceStateSignature(
    state,
    generateUserDeviceKeys().signingKeyPair.signingPublicKey,
  ).catch((error: unknown) => error);
  expect(wrongKey).toHaveProperty("code", "signer_mismatch");
  // The signing device's own signature still verifies after a round trip.
  expect(
    (
      await advanceWith(
        scene,
        await signUserDeviceState(
          unsigned,
          laptop.signingKeyPair.signingPrivateKey,
        ),
      )
    ).ok,
  ).toBe(true);
});

test("a link carries exactly the keys its state introduces", async () => {
  const scene = await pairedState();
  const { link } = scene.paired.bundle;
  const [phoneKeys] = link.addedDeviceKeys;
  if (!phoneKeys) throw new Error("missing keys");
  const other = generateUserDeviceKeys();
  const advance = (change: object) =>
    advanceUserDeviceChain({
      identity: scene.chain.identity,
      progress: scene.genesis,
      link: { ...link, ...change },
    });

  expectVerificationError(
    await advance({ addedDeviceKeys: [] }),
    "missing_dependency",
  );
  expectVerificationError(
    await advance({
      addedDeviceKeys: [
        phoneKeys,
        {
          deviceId: other.deviceId,
          signingPublicKey: bytesToBase64(
            other.signingKeyPair.signingPublicKey,
          ),
          encapsulationPublicKey: bytesToBase64(
            other.encapsulationKeyPair.publicKey,
          ),
        },
      ],
    }),
    "missing_dependency",
  );
  expectVerificationError(
    await advance({
      addedDeviceKeys: [
        {
          ...phoneKeys,
          signingPublicKey: bytesToBase64(
            other.signingKeyPair.signingPublicKey,
          ),
        },
      ],
    }),
    "hash_mismatch",
  );
  expectVerificationError(
    await advance({
      addedDeviceKeys: [
        {
          ...phoneKeys,
          encapsulationPublicKey: bytesToBase64(
            other.encapsulationKeyPair.publicKey,
          ),
        },
      ],
    }),
    "hash_mismatch",
  );
  expectVerificationError(
    await advance({
      addedDeviceKeys: [{ ...phoneKeys, encapsulationPublicKey: "AAAA" }],
    }),
    "invalid_shape",
  );
  // A pairing keeps the key epoch, so it must not repeat the user key.
  expectVerificationError(
    await advance({
      userEncryptionPublicKey:
        scene.genesis.keyEpochs[0]?.userEncryptionPublicKey,
    }),
    "invalid_shape",
  );
  expectVerificationError(await advance({ extra: true }), "invalid_shape");
  expectVerificationError(
    await advance({
      addedDeviceKeys: Array.from(
        { length: MAX_USER_DEVICES + 1 },
        () => phoneKeys,
      ),
    }),
    "invalid_shape",
  );

  // A device cannot commit an encapsulation key that encapsulation rejects:
  // the state signs the malformed key's fingerprint, and the key is refused.
  const malformed = other.encapsulationKeyPair.publicKey.slice();
  malformed.fill(0xff, 0, 2);
  const state = scene.paired.bundle.link.state;
  const malformedFingerprint = await toFingerprint(malformed);
  const committed = await signUserDeviceState(
    {
      ...toUnsignedUserDeviceState(state),
      devices: state.devices.map((device) =>
        device.deviceId === phoneKeys.deviceId
          ? {
              ...device,
              encapsulationKeyFingerprint: malformedFingerprint,
            }
          : device,
      ),
    },
    scene.laptop.signingKeyPair.signingPrivateKey,
  );
  expectVerificationError(
    await advance({
      state: committed,
      addedDeviceKeys: [
        { ...phoneKeys, encapsulationPublicKey: bytesToBase64(malformed) },
      ],
    }),
    "invalid_shape",
  );

  // Genesis opens key epoch 1, so it must carry that key, and the right one.
  const genesisLink = scene.chain.bundles[0]?.link;
  if (!genesisLink) throw new Error("missing genesis");
  const start = (userEncryptionPublicKey: string | null) =>
    advanceUserDeviceChain({
      identity: scene.chain.identity,
      progress: null,
      link: { ...genesisLink, userEncryptionPublicKey },
    });
  expectVerificationError(await start(null), "invalid_shape");
  expectVerificationError(
    await start(bytesToBase64(other.encapsulationKeyPair.publicKey)),
    "hash_mismatch",
  );
});
