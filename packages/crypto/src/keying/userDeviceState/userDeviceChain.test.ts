import { expect, test } from "bun:test";
import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
  MAX_USER_DEVICE_STATE_VERSION,
} from "@tearleads/validators/util";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { KeyingVerificationError } from "../index";
import {
  advanceUserDeviceChain,
  assertUserDeviceChainExtendsCheckpoint,
  resolveUserDeviceSigner,
  resolveUserEncryptionKey,
  userDeviceStateCheckpoint,
  verifyUserDeviceChain,
} from "./userDeviceChain";
import { openUserDeviceLabel } from "./userDeviceLabel";
import {
  createUserDevices,
  createUserRoot,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import { activeUserDevices } from "./userDeviceStateTransition";
import { unwrapUserKeyEpochSecret } from "./userKeyEnvelopes";
import {
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
} from "./userKeyEpoch";
import { openUserKeyring } from "./userKeyring";

function expectCode(run: () => unknown, code: string) {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(KeyingVerificationError);
    expect(error).toHaveProperty("code", code);
    return;
  }
  throw new Error(`Expected a ${code} refusal`);
}

async function expectRejection(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(KeyingVerificationError);
  expect(error).toHaveProperty("code", code);
}

test("genesis enrolls the first device under the root identity", async () => {
  const [laptop] = createUserDevices(1);
  if (!laptop) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  const { head } = chain.verified;

  expect(head).toMatchObject({
    version: 1,
    keyEpoch: 1,
    prevStateHash: null,
    sealedUserKeyringHash: null,
    signerKind: "root",
    signerDeviceId: null,
  });
  expect(activeUserDevices(chain.verified)).toHaveLength(1);
  expect(
    resolveUserEncryptionKey(chain.verified)?.userEncryptionPublicKey,
  ).toEqual(
    deriveUserEncryptionKeyPair(chain.secrets[0] ?? new Uint8Array()).publicKey,
  );

  const replayed = await verifyUserDeviceChain({
    identity: chain.identity,
    links: chain.links,
  });
  expect(replayed).toEqual({ ok: true, value: chain.verified });
});

test("a device pairs another by public key without a new key epoch", async () => {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  const paired = await chain.apply({ add: [phone], signer: laptop });
  const { link } = paired.bundle;

  expect(paired.progress.head).toMatchObject({
    version: 2,
    keyEpoch: 1,
    signerKind: "device",
    signerDeviceId: laptop.deviceId,
  });
  // The link carries only what is new: the phone's keys, and no user key.
  expect(link.addedDeviceKeys.map((keys) => keys.deviceId)).toEqual([
    phone.deviceId,
  ]);
  expect(link.userEncryptionPublicKey).toBeNull();

  const secret = await unwrapUserKeyEpochSecret({
    state: paired.progress.head,
    keyEnvelopes: paired.keyEnvelopes,
    deviceId: phone.deviceId,
    secretKey: phone.encapsulationKeyPair.secretKey,
  });
  expect(secret).toEqual(chain.secrets[0] ?? new Uint8Array());
  const entry = paired.progress.head.devices.find(
    (device) => device.deviceId === phone.deviceId,
  );
  expect(
    await openUserDeviceLabel({
      secret,
      userId: chain.identity.userId,
      deviceId: phone.deviceId,
      encryptedLabel: entry?.encryptedLabel ?? "",
    }),
  ).toBe(`device ${phone.deviceId.slice(0, 8)}`);
});

test("revoking a device rotates the key epoch away from it", async () => {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop, phone);
  const pairedHash = chain.verified.stateHashes[0] ?? "";
  const revoked = await chain.apply({ remove: [phone], signer: laptop });
  const { head } = revoked.progress;

  expect(head).toMatchObject({ version: 2, keyEpoch: 2 });
  expect(revoked.bundle.link.userEncryptionPublicKey).not.toBeNull();
  expect(activeUserDevices(revoked.progress).map((d) => d.deviceId)).toEqual([
    laptop.deviceId,
  ]);

  // The revoked phone has no envelope for the new epoch.
  await expectRejection(
    unwrapUserKeyEpochSecret({
      state: head,
      keyEnvelopes: revoked.keyEnvelopes,
      deviceId: phone.deviceId,
      secretKey: phone.encapsulationKeyPair.secretKey,
    }),
    "missing_dependency",
  );

  // The surviving laptop reads the new epoch and every epoch before it.
  const current = await unwrapUserKeyEpochSecret({
    state: head,
    keyEnvelopes: revoked.keyEnvelopes,
    deviceId: laptop.deviceId,
    secretKey: laptop.encapsulationKeyPair.secretKey,
  });
  const predecessors = await openUserKeyring({
    keyring: revoked.sealedUserKeyring,
    currentSecret: current,
  });
  expect(predecessors.map((entry) => entry.secret)).toEqual([
    chain.secrets[0] ?? new Uint8Array(),
  ]);
  expect(predecessors[0]?.userEncryptionKeyFingerprint).toBe(
    revoked.progress.keyEpochs[0]?.userEncryptionKeyFingerprint ?? "",
  );

  // Each key epoch resolves to its own key; an epoch the chain lacks to none.
  expect(resolveUserEncryptionKey(revoked.progress, 1)).toMatchObject({
    keyEpoch: 1,
    userEncryptionKeyFingerprint:
      revoked.progress.keyEpochs[0]?.userEncryptionKeyFingerprint ?? "",
  });
  expect(resolveUserEncryptionKey(revoked.progress)).toMatchObject({
    keyEpoch: 2,
    userEncryptionKeyFingerprint: head.userEncryptionKeyFingerprint,
  });
  expect(resolveUserEncryptionKey(revoked.progress, 3)).toBeNull();
  expect(resolveUserEncryptionKey(revoked.progress, 0)).toBeNull();

  // What the phone signed while active stays verifiable; nothing after does.
  const signer = {
    progress: revoked.progress,
    deviceId: phone.deviceId,
    signingKeyFingerprint:
      revoked.progress.devices.find((d) => d.deviceId === phone.deviceId)
        ?.signingKeyFingerprint ?? "",
  };
  const historical = resolveUserDeviceSigner({
    ...signer,
    stateHash: pairedHash,
  });
  expect(historical.ok && historical.value.signingPublicKey).toEqual(
    phone.signingKeyPair.signingPublicKey,
  );
  expectVerificationError(
    resolveUserDeviceSigner({
      ...signer,
      stateHash: revoked.progress.stateHashes[1] ?? "",
    }),
    "unauthorized",
  );
  expectVerificationError(
    resolveUserDeviceSigner({ ...signer, stateHash: "0".repeat(64) }),
    "missing_dependency",
  );
  expectVerificationError(
    resolveUserDeviceSigner({
      ...signer,
      stateHash: pairedHash,
      signingKeyFingerprint: "f".repeat(64),
    }),
    "signer_mismatch",
  );
});

test("a device may sign its own removal", async () => {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop, phone);
  const left = await chain.apply({ remove: [phone], signer: phone });

  expect(left.progress.head).toMatchObject({
    keyEpoch: 2,
    signerKind: "device",
    signerDeviceId: phone.deviceId,
  });
  expect(left.progress.head.devices.map((d) => d.deviceId)).toEqual([
    laptop.deviceId,
  ]);
  // Having left, it signs nothing further.
  await expectRejection(
    chain.author({ rotate: true, signer: phone }, [
      ...chain.secrets,
      createUserKeyEpochSecret(),
    ]),
    "unauthorized",
  );
});

test("the root identity overrides a stolen device that revoked the others", async () => {
  const [laptop, stolen, replacement] = createUserDevices(3);
  if (!laptop || !stolen || !replacement) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop, stolen);
  await chain.apply({ remove: [laptop], signer: stolen });

  // The honest laptop can no longer sign; the root still can.
  await expectRejection(
    chain.author({ remove: [stolen], signer: laptop }),
    "unauthorized",
  );
  const recovered = await chain.apply({ remove: [stolen], add: [replacement] });

  expect(recovered.progress.head).toMatchObject({
    version: 3,
    keyEpoch: 3,
    signerKind: "root",
  });
  expect(activeUserDevices(recovered.progress).map((d) => d.deviceId)).toEqual([
    replacement.deviceId,
  ]);
  await expectRejection(
    chain.author({ add: createUserDevices(1), signer: stolen }),
    "unauthorized",
  );
});

test("root recovers into reserved headroom after a compromised device hits device-signed caps", async () => {
  const [stolen, replacement] = createUserDevices(2);
  if (!stolen || !replacement) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(stolen);
  const base = chain.verified;
  const [template] = base.devices;
  if (!template) throw new Error("missing device");

  const retired = Array.from(
    { length: MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES - base.devices.length },
    (_, index) => ({
      ...template,
      deviceId: crypto.randomUUID(),
      signingKeyFingerprint: `a${index.toString(16).padStart(63, "0")}`,
      encapsulationKeyFingerprint: `b${index.toString(16).padStart(63, "0")}`,
      removedVersion: 1,
    }),
  );
  chain.progress = {
    ...base,
    head: {
      ...base.head,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
    },
    stateHashes: Array.from(
      { length: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION },
      (_, index) =>
        index === MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION - 1
          ? (base.stateHashes[0] ?? "c".repeat(64))
          : `d${index.toString(16).padStart(63, "0")}`,
    ),
    devices: [...retired, ...base.devices],
  };

  // The compromised device cannot spend root-reserved headroom.
  await expectRejection(
    chain.author({ add: [replacement], signer: stolen }),
    "unauthorized",
  );
  await expectRejection(
    chain.author({ remove: [stolen], signer: stolen }),
    "unauthorized",
  );

  // The root identity revokes the compromised device and enrolls a replacement
  // in a single state inside the reserved headroom.
  const recovered = await chain.apply({ remove: [stolen], add: [replacement] });
  expect(recovered.progress.head).toMatchObject({
    version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
    keyEpoch: 2,
    signerKind: "root",
  });
  expect(activeUserDevices(recovered.progress).map((d) => d.deviceId)).toEqual([
    replacement.deviceId,
  ]);
});

test("the recovery key recovers every key epoch with no device left", async () => {
  const [laptop] = createUserDevices(1);
  if (!laptop) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  const emptied = await chain.apply({ remove: [laptop] });

  expect(activeUserDevices(emptied.progress)).toHaveLength(0);
  const current = await unwrapUserKeyEpochSecret({
    state: emptied.progress.head,
    keyEnvelopes: emptied.keyEnvelopes,
    deviceId: null,
    secretKey: chain.root.rootRecoveryKeyPair.secretKey,
  });
  expect(current).toEqual(chain.secrets[1] ?? new Uint8Array());
  const [first] = await openUserKeyring({
    keyring: emptied.sealedUserKeyring,
    currentSecret: current,
  });
  expect(first?.secret).toEqual(chain.secrets[0] ?? new Uint8Array());
});

test("a chain is verified only against the root identity it belongs to", async () => {
  const chain = await UserDeviceChainFixture.start(...createUserDevices(1));
  const [genesis] = chain.links;
  if (!genesis) throw new Error("missing genesis");
  const other = createUserRoot(chain.identity.userId).identity;

  expectVerificationError(
    await advanceUserDeviceChain({
      identity: other,
      progress: null,
      link: genesis,
    }),
    "object_mismatch",
  );
  expectVerificationError(
    await advanceUserDeviceChain({
      identity: { ...chain.identity, userId: crypto.randomUUID() },
      progress: null,
      link: genesis,
    }),
    "object_mismatch",
  );
  expectVerificationError(
    await verifyUserDeviceChain({ identity: chain.identity, links: [] }),
    "missing_dependency",
  );
  // Saved progress is held to the identity too, with or without new links.
  expectVerificationError(
    await verifyUserDeviceChain({
      identity: other,
      progress: chain.verified,
      links: [],
    }),
    "object_mismatch",
  );
  expect(
    await verifyUserDeviceChain({
      identity: chain.identity,
      progress: chain.verified,
      links: [],
    }),
  ).toEqual({ ok: true, value: chain.verified });
});

test("a local checkpoint refuses a rolled-back or forked chain", async () => {
  const [laptop, phone, tablet] = createUserDevices(3);
  if (!laptop || !phone || !tablet) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  const genesis = chain.verified;
  await chain.apply({ add: [phone], signer: laptop });
  const checkpoint = userDeviceStateCheckpoint(chain.verified);

  assertUserDeviceChainExtendsCheckpoint(chain.verified, null);
  assertUserDeviceChainExtendsCheckpoint(chain.verified, checkpoint);
  assertUserDeviceChainExtendsCheckpoint(
    chain.verified,
    userDeviceStateCheckpoint(genesis),
  );
  // A malformed checkpoint is refused as such, whatever version it claims.
  expectCode(
    () =>
      assertUserDeviceChainExtendsCheckpoint(chain.verified, {
        ...checkpoint,
        version: 99,
        stateHash: "not a hash",
      }),
    "hash_mismatch",
  );
  expectCode(
    () =>
      assertUserDeviceChainExtendsCheckpoint(chain.verified, {
        ...checkpoint,
        userId: "someone",
      }),
    "invalid_shape",
  );
  expectCode(
    () =>
      assertUserDeviceChainExtendsCheckpoint(chain.verified, {
        ...checkpoint,
        version: MAX_USER_DEVICE_STATE_VERSION + 1,
      }),
    "invalid_shape",
  );
  expectCode(
    () => assertUserDeviceChainExtendsCheckpoint(genesis, checkpoint),
    "rollback",
  );

  // A second, equally well-signed version 2 is a fork of the remembered one.
  chain.progress = genesis;
  const fork = await chain.author({ add: [tablet], signer: laptop });
  expectCode(
    () => assertUserDeviceChainExtendsCheckpoint(fork.progress, checkpoint),
    "equivocation",
  );
  expectCode(
    () =>
      assertUserDeviceChainExtendsCheckpoint(fork.progress, {
        ...checkpoint,
        userId: crypto.randomUUID(),
      }),
    "object_mismatch",
  );
});
