import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { sealedUserKeyringBytes } from "@tearleads/validators/util";
import { hexToBytes } from "../../primitives/hex";
import { encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { signUserDeviceState } from "./userDeviceState";
import {
  createRotatedUserDeviceChain,
  createUserDevices,
  flipLastBase64Byte,
  refusalCodeOf,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import {
  recoverUserKeyEpochSecrets,
  type VerifiedUserDeviceStateBundle,
  verifyUserDeviceHeadArtifacts,
  verifyUserDeviceStateBundle,
} from "./userDeviceStateBundle";
import { USER_KEYRING_SEAL_SUITE } from "./userDeviceStateTypes";
import {
  computeUserEncryptionKeyFingerprint,
  createUserKeyEpochSecret,
  deriveUserKeyringSealKey,
} from "./userKeyEpoch";
import {
  assertSealedUserKeyringMatchesState,
  computeSealedUserKeyringHash,
  normalizeSealedUserKeyring,
  openUserKeyring,
  sealUserKeyring,
} from "./userKeyring";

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
    refusalCodeOf(openUserKeyring({ keyring: value, currentSecret: secret }));
  expect(await open(keyring, secrets[0])).toBe("object_mismatch");
  // The associated data binds the user and the key epoch.
  expect(await open({ ...keyring, userId: crypto.randomUUID() })).toBe(
    "hash_mismatch",
  );
  expect(
    await open({ ...keyring, sealed: flipLastBase64Byte(keyring.sealed) }),
  ).toBe("hash_mismatch");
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
    await refusalCodeOf(
      sealUserKeyring({
        userId,
        currentSecret,
        predecessorSecrets: [...predecessorSecrets.slice(0, 2), currentSecret],
      }),
    ),
  ).toBe("key_epoch_reuse");
});

test("a bundle's keyring is the one its state signs", async () => {
  const { chain, previous, rotated } = await createRotatedUserDeviceChain();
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
      await refusalCodeOf(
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
  expect(
    await refusalCodeOf(assertSealedUserKeyringMatchesState(head, keyring)),
  ).toBe("accepted");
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

/** What a dishonest device could seal: any entries, under the real key. */
async function forgeKeyring(input: {
  userId: string;
  currentSecret: Uint8Array;
  entries: readonly { names: Uint8Array; carries: Uint8Array }[];
  header?: { formatVersion: number; entryCount: number };
}) {
  const plaintext = new Uint8Array(8 + 64 * input.entries.length);
  const view = new DataView(plaintext.buffer);
  view.setUint32(0, input.header?.formatVersion ?? 1);
  view.setUint32(4, input.header?.entryCount ?? input.entries.length);
  for (const [index, entry] of input.entries.entries()) {
    plaintext.set(
      hexToBytes(await computeUserEncryptionKeyFingerprint(entry.names)),
      8 + 64 * index,
    );
    plaintext.set(entry.carries, 40 + 64 * index);
  }
  const userEncryptionKeyFingerprint =
    await computeUserEncryptionKeyFingerprint(input.currentSecret);
  const keyEpoch = input.entries.length + 1;
  const sealed = await encryptWithDek(
    plaintext,
    deriveUserKeyringSealKey(input.currentSecret),
    new TextEncoder().encode(
      serializeKeyingCanonicalJson({
        domain: "tearleads.user-keyring.aad",
        payload: {
          version: 1,
          sealingSuite: USER_KEYRING_SEAL_SUITE,
          userId: input.userId,
          keyEpoch,
          userEncryptionKeyFingerprint,
        },
      }),
    ),
  );
  return {
    version: 1,
    sealingSuite: USER_KEYRING_SEAL_SUITE,
    userId: input.userId,
    keyEpoch,
    userEncryptionKeyFingerprint,
    iv: bytesToBase64(sealed.iv),
    sealed: bytesToBase64(sealed.ciphertext),
  };
}

test("a keyring entry must derive the key it names, once", async () => {
  const userId = crypto.randomUUID();
  const currentSecret = createUserKeyEpochSecret();
  const first = createUserKeyEpochSecret();
  const second = createUserKeyEpochSecret();
  const open = async (
    entries: readonly { names: Uint8Array; carries: Uint8Array }[],
    header?: { formatVersion: number; entryCount: number },
  ) =>
    refusalCodeOf(
      openUserKeyring({
        keyring: await forgeKeyring({
          userId,
          currentSecret,
          entries,
          ...(header ? { header } : {}),
        }),
        currentSecret,
      }),
    );
  const one = [{ names: first, carries: first }];

  // A plaintext header that disagrees with the keyring's key epoch.
  expect(await open(one, { formatVersion: 2, entryCount: 1 })).toBe(
    "invalid_shape",
  );
  expect(await open(one, { formatVersion: 1, entryCount: 2 })).toBe(
    "invalid_shape",
  );
  // A keyring holds at least one predecessor.
  expect(
    await refusalCodeOf(
      sealUserKeyring({ userId, currentSecret, predecessorSecrets: [] }),
    ),
  ).toBe("invalid_shape");

  expect(
    await open([
      { names: first, carries: first },
      { names: second, carries: second },
    ]),
  ).toBe("accepted");
  // An entry that names the real predecessor key but carries another secret.
  expect(await open([{ names: first, carries: second }])).toBe("hash_mismatch");
  // One epoch repeated, or the current epoch passed off as a predecessor.
  expect(
    await open([
      { names: first, carries: first },
      { names: first, carries: first },
    ]),
  ).toBe("key_epoch_reuse");
  expect(await open([{ names: currentSecret, carries: currentSecret }])).toBe(
    "key_epoch_reuse",
  );
});

test("a device recovers exactly the key epochs its chain records", async () => {
  const { chain, laptop, previous, rotated } =
    await createRotatedUserDeviceChain();
  const recover = (
    verified: VerifiedUserDeviceStateBundle,
    deviceId: string | null = laptop.deviceId,
    secretKey = laptop.encapsulationKeyPair.secretKey,
  ) => recoverUserKeyEpochSecrets({ verified, deviceId, secretKey });

  expect(await recover(rotated)).toEqual(chain.secrets);
  expect(
    await recover(rotated, null, chain.root.rootRecoveryKeyPair.secretKey),
  ).toEqual(chain.secrets);

  // Authoring refuses predecessor secrets that are not the chain's own. The
  // chain here has no labels, whose re-sealing would also trip on them.
  const [tablet] = createUserDevices(1);
  if (!tablet) throw new Error("missing device");
  const unlabeled = new UserDeviceChainFixture();
  unlabeled.labels = false;
  await unlabeled.apply({ add: [tablet] });
  expect(
    await refusalCodeOf(
      unlabeled.author({ rotate: true, signer: tablet }, [
        createUserKeyEpochSecret(),
        createUserKeyEpochSecret(),
      ]),
    ),
  ).toBe("hash_mismatch");
  expect(
    await refusalCodeOf(
      unlabeled.author({ rotate: true, signer: tablet }, [
        ...unlabeled.secrets,
        createUserKeyEpochSecret(),
      ]),
    ),
  ).toBe("accepted");

  const wrongSecrets = [createUserKeyEpochSecret(), chain.secrets[1]];
  // A device that bypasses authoring can still sign a state over a keyring
  // holding the wrong predecessor. It verifies, since no verifier sees inside
  // a keyring, and is refused when another device recovers from it.
  const forgedKeyring = await sealUserKeyring({
    userId: chain.identity.userId,
    currentSecret: wrongSecrets[1] ?? new Uint8Array(),
    predecessorSecrets: wrongSecrets.slice(0, 1).filter((secret) => !!secret),
  });
  const forgedState = await signUserDeviceState(
    {
      ...rotated.progress.head,
      sealedUserKeyringHash: await computeSealedUserKeyringHash(forgedKeyring),
    },
    laptop.signingKeyPair.signingPrivateKey,
  );
  const forged = await verifyUserDeviceStateBundle({
    identity: chain.identity,
    progress: previous,
    bundle: {
      ...rotated.bundle,
      link: { ...rotated.bundle.link, state: forgedState },
      sealedUserKeyring: forgedKeyring,
    },
  });
  if (!forged.ok) throw forged.error;
  expect(await refusalCodeOf(recover(forged.value))).toBe("hash_mismatch");
});

test("a served head's artifacts are checked against the verified chain", async () => {
  const { chain, previous, rotated } = await createRotatedUserDeviceChain();
  const genesis = chain.bundles[0];
  if (!genesis) throw new Error("missing genesis");
  const check = (keyEnvelopes: unknown, sealedUserKeyring: unknown) =>
    verifyUserDeviceHeadArtifacts({
      progress: rotated.progress,
      keyEnvelopes,
      sealedUserKeyring,
    });

  const accepted = await check(rotated.keyEnvelopes, rotated.sealedUserKeyring);
  if (!accepted.ok) throw accepted.error;
  expect(
    await recoverUserKeyEpochSecrets({
      verified: accepted.value,
      deviceId: null,
      secretKey: chain.root.rootRecoveryKeyPair.secretKey,
    }),
  ).toEqual(chain.secrets);
  // Envelopes of an earlier state, a missing keyring, and a keyring where the
  // head commits to none.
  expectVerificationError(
    await check(genesis.keyEnvelopes, rotated.sealedUserKeyring),
    "hash_mismatch",
  );
  expectVerificationError(
    await check(rotated.keyEnvelopes, null),
    "missing_dependency",
  );
  expectVerificationError(
    await verifyUserDeviceHeadArtifacts({
      progress: previous,
      keyEnvelopes: genesis.keyEnvelopes,
      sealedUserKeyring: rotated.sealedUserKeyring,
    }),
    "missing_dependency",
  );
});
