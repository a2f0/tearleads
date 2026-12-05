import { expect, test } from "bun:test";
import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
  MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
  MAX_USER_LIFETIME_DEVICES,
} from "@tearleads/validators/util";
import type { UserDeviceKeys } from "../../identity/userDeviceKeys";
import { KeyingVerificationError } from "../index";
import {
  createUserDevices,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import {
  getUserDeviceStateTransitionMismatch,
  type UserDeviceStateTransitionMismatch,
} from "./userDeviceStateTransition";
import type {
  UnsignedUserDeviceState,
  UserDeviceChainProgress,
} from "./userDeviceStateTypes";
import { createUserKeyEpochSecret } from "./userKeyEpoch";

const OTHER_HASH = "a".repeat(64);

interface Scene {
  readonly chain: UserDeviceChainFixture;
  readonly laptop: UserDeviceKeys;
  readonly phone: UserDeviceKeys;
  /** Verified through version 2: the laptop paired the phone. */
  readonly previous: UserDeviceChainProgress;
  /** A valid version 3 in which the laptop pairs a tablet. */
  readonly next: UnsignedUserDeviceState;
}

async function scene(): Promise<Scene> {
  const [laptop, phone, tablet] = createUserDevices(3);
  if (!laptop || !phone || !tablet) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  await chain.apply({ add: [phone], signer: laptop });
  const previous = chain.verified;
  const authored = await chain.author({ add: [tablet], signer: laptop });
  return { chain, laptop, phone, previous, next: authored.progress.head };
}

function mismatch(
  previous: UserDeviceChainProgress | null,
  next: UnsignedUserDeviceState,
): UserDeviceStateTransitionMismatch | null {
  return getUserDeviceStateTransitionMismatch({ previous, next });
}

async function expectRefusal(
  promise: Promise<unknown>,
  code: string,
  reason: UserDeviceStateTransitionMismatch,
) {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(KeyingVerificationError);
  expect(error).toHaveProperty("code", code);
  expect(String(error)).toContain(reason);
}

test("a valid successor has no mismatch", async () => {
  const { next, previous } = await scene();
  expect(mismatch(previous, next)).toBeNull();
});

test("genesis is version 1 and root-signed", async () => {
  const { chain, laptop, next } = await scene();
  const genesis = chain.bundles[0]?.link.state;
  if (!genesis) throw new Error("missing genesis");

  expect(mismatch(null, genesis)).toBeNull();
  expect(mismatch(null, next)).toBe("version_not_contiguous");
  expect(
    mismatch(null, {
      ...genesis,
      signerKind: "device",
      signerDeviceId: laptop.deviceId,
      signerKeyFingerprint: genesis.devices[0]?.signingKeyFingerprint ?? "",
    }),
  ).toBe("genesis_not_root_signed");
});

test("a successor extends the head of the same user and root", async () => {
  const { next, previous } = await scene();

  expect(mismatch(previous, { ...next, userId: crypto.randomUUID() })).toBe(
    "user_mismatch",
  );
  expect(
    mismatch(previous, { ...next, rootSigningKeyFingerprint: OTHER_HASH }),
  ).toBe("root_identity_changed");
  expect(
    mismatch(previous, { ...next, rootRecoveryKeyFingerprint: OTHER_HASH }),
  ).toBe("root_identity_changed");
  expect(mismatch(previous, { ...next, version: next.version + 1 })).toBe(
    "version_not_contiguous",
  );
  expect(mismatch(previous, { ...next, version: previous.head.version })).toBe(
    "version_not_contiguous",
  );
  expect(mismatch(previous, { ...next, prevStateHash: OTHER_HASH })).toBe(
    "previous_hash_mismatch",
  );
});

test("only the root or a device the head holds may sign", async () => {
  const { chain, laptop, next, phone, previous } = await scene();
  const tablet = next.devices.find(
    (device) =>
      device.deviceId !== laptop.deviceId && device.deviceId !== phone.deviceId,
  );
  if (!tablet) throw new Error("missing tablet");

  // The device a state adds cannot sign its own admission.
  expect(
    mismatch(previous, {
      ...next,
      signerDeviceId: tablet.deviceId,
      signerKeyFingerprint: tablet.signingKeyFingerprint,
    }),
  ).toBe("signer_not_active");
  // A device id the head holds, under a key it does not.
  expect(
    mismatch(previous, { ...next, signerKeyFingerprint: OTHER_HASH }),
  ).toBe("signer_not_active");
  // A removed device signs nothing further.
  await chain.apply({ remove: [phone], signer: laptop });
  await expectRefusal(
    chain.author({ add: createUserDevices(1), signer: phone }),
    "unauthorized",
    "signer_not_active",
  );
  // The root needs no device.
  expect(
    mismatch(previous, {
      ...next,
      signerKind: "root",
      signerDeviceId: null,
      signerKeyFingerprint: next.rootSigningKeyFingerprint,
    }),
  ).toBeNull();
});

test("a device's keys never change and never return", async () => {
  const { chain, laptop, next, phone, previous } = await scene();
  const swapKeys = (signingKeyFingerprint: string) =>
    next.devices.map((device) =>
      device.deviceId === phone.deviceId
        ? { ...device, signingKeyFingerprint }
        : device,
    );

  expect(mismatch(previous, { ...next, devices: swapKeys(OTHER_HASH) })).toBe(
    "device_identity_changed",
  );
  expect(
    mismatch(previous, {
      ...next,
      devices: next.devices.map((device) =>
        device.deviceId === phone.deviceId
          ? { ...device, addedAt: next.signedAt }
          : device,
      ),
    }),
  ).toBe("device_identity_changed");
  // An added device is stamped with the signing time of the state adding it.
  expect(
    mismatch(previous, {
      ...next,
      devices: next.devices.map((device) =>
        device.addedAt === next.signedAt
          ? { ...device, addedAt: previous.head.signedAt }
          : device,
      ),
    }),
  ).toBe("device_added_at_mismatch");

  // Once removed, neither the phone's id nor either of its keys comes back.
  await chain.apply({ remove: [phone], signer: laptop });
  await expectRefusal(
    chain.author({ add: [phone], signer: laptop }),
    "duplicate_entry",
    "device_key_reuse",
  );
  const [fresh] = createUserDevices(1);
  if (!fresh) throw new Error("missing device");
  await expectRefusal(
    chain.author({
      add: [{ ...fresh, signingKeyPair: phone.signingKeyPair }],
      signer: laptop,
    }),
    "duplicate_entry",
    "device_key_reuse",
  );
  await expectRefusal(
    chain.author({
      add: [{ ...fresh, encapsulationKeyPair: phone.encapsulationKeyPair }],
      signer: laptop,
    }),
    "duplicate_entry",
    "device_key_reuse",
  );
});

test("removing a device requires a new key epoch", async () => {
  const { chain, laptop, phone } = await scene();

  await expectRefusal(
    chain.author({ remove: [phone], signer: laptop }),
    "key_epoch_reuse",
    "removal_without_key_rotation",
  );
  // The root is held to the same rule.
  await expectRefusal(
    chain.author({ remove: [phone] }),
    "key_epoch_reuse",
    "removal_without_key_rotation",
  );
  const revoked = await chain.apply({ remove: [phone], signer: laptop });
  expect(revoked.progress.head.keyEpoch).toBe(2);
});

test("the key epoch advances by one, under a key never used before", async () => {
  const { chain, laptop, next, phone, previous } = await scene();
  const head = previous.head;

  expect(
    mismatch(previous, { ...next, userEncryptionKeyFingerprint: OTHER_HASH }),
  ).toBe("key_change_without_epoch");
  expect(
    mismatch(previous, {
      ...next,
      keyEpoch: head.keyEpoch + 1,
      sealedUserKeyringHash: OTHER_HASH,
    }),
  ).toBe("epoch_advance_without_key_change");
  expect(
    mismatch(previous, {
      ...next,
      keyEpoch: head.keyEpoch + 2,
      userEncryptionKeyFingerprint: OTHER_HASH,
    }),
  ).toBe("key_epoch_jump");

  // A voluntary rotation needs no removal.
  const rotated = await chain.apply({ rotate: true, signer: laptop });
  expect(rotated.progress.head.keyEpoch).toBe(2);
  expect(
    mismatch(rotated.progress, {
      ...rotated.progress.head,
      version: 3,
      prevStateHash: rotated.progress.stateHashes[2] ?? null,
      keyEpoch: 1,
      userEncryptionKeyFingerprint: head.userEncryptionKeyFingerprint,
    }),
  ).toBe("version_not_contiguous");
  expect(
    mismatch(rotated.progress, {
      ...rotated.progress.head,
      version: 4,
      prevStateHash: rotated.progress.stateHashes[2] ?? null,
      keyEpoch: 1,
      userEncryptionKeyFingerprint: head.userEncryptionKeyFingerprint,
    }),
  ).toBe("key_epoch_decrease");

  // A later epoch may not return to an earlier epoch's key. Sealing the
  // keyring refuses the reused secret first; the transition rule stands alone.
  expect(
    mismatch(rotated.progress, {
      ...rotated.progress.head,
      version: 4,
      prevStateHash: rotated.progress.stateHashes[2] ?? null,
      keyEpoch: 3,
      userEncryptionKeyFingerprint: head.userEncryptionKeyFingerprint,
    }),
  ).toBe("key_reuse");
  const reused = await chain
    .author({ remove: [phone], signer: laptop }, [
      ...chain.secrets,
      chain.secrets[0] ?? createUserKeyEpochSecret(),
    ])
    .catch((error: unknown) => error);
  expect(reused).toBeInstanceOf(KeyingVerificationError);
  expect(reused).toHaveProperty("code", "key_epoch_reuse");
});

test("a chain holds a bounded number of devices over its lifetime", async () => {
  const { next, previous } = await scene();
  const [template] = previous.devices;
  if (!template) throw new Error("missing device");
  // A chain that has already held as many devices as it may ever hold.
  const retired = Array.from(
    { length: MAX_USER_LIFETIME_DEVICES - previous.devices.length },
    (_, index) => ({
      ...template,
      deviceId: crypto.randomUUID(),
      signingKeyFingerprint: index.toString(16).padStart(64, "0"),
      encapsulationKeyFingerprint: index.toString(16).padStart(64, "1"),
      removedVersion: 1,
    }),
  );
  const full = { ...previous, devices: [...retired, ...previous.devices] };

  expect(mismatch(full, next)).toBe("device_lifetime_limit");
  expect(
    mismatch(full, {
      ...next,
      signerKind: "root",
      signerDeviceId: null,
      signerKeyFingerprint: next.rootSigningKeyFingerprint,
    }),
  ).toBe("device_lifetime_limit");
  // Keeping the devices it has is still allowed.
  expect(
    mismatch(full, {
      ...next,
      devices: next.devices.filter((device) =>
        previous.head.devices.some((kept) => kept.deviceId === device.deviceId),
      ),
    }),
  ).toBeNull();
});

test("device-signed transitions stop before root-reserved headroom", async () => {
  const { next, previous } = await scene();
  const [template] = previous.devices;
  if (!template) throw new Error("missing device");
  const rootSigned = (
    state: UnsignedUserDeviceState,
  ): UnsignedUserDeviceState => ({
    ...state,
    signerKind: "root",
    signerDeviceId: null,
    signerKeyFingerprint: state.rootSigningKeyFingerprint,
  });

  // 1. Lifetime device headroom: devices stop at the soft cap; root proceeds.
  const retiredToSoftCap = Array.from(
    {
      length: MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES - previous.devices.length,
    },
    (_, index) => ({
      ...template,
      deviceId: crypto.randomUUID(),
      signingKeyFingerprint: `2${index.toString(16).padStart(63, "0")}`,
      encapsulationKeyFingerprint: `3${index.toString(16).padStart(63, "0")}`,
      removedVersion: 1,
    }),
  );
  const atDeviceCap: UserDeviceChainProgress = {
    ...previous,
    devices: [...retiredToSoftCap, ...previous.devices],
  };
  expect(mismatch(atDeviceCap, next)).toBe("device_cap_requires_root");
  expect(mismatch(atDeviceCap, rootSigned(next))).toBeNull();

  // Even after root has spent lifetime-device headroom, an active device may
  // still keep or remove existing devices while version and epoch stay below
  // the device-signed caps.
  const pastDeviceCap: UserDeviceChainProgress = {
    ...atDeviceCap,
    devices: [
      {
        ...template,
        deviceId: crypto.randomUUID(),
        signingKeyFingerprint: "4".repeat(64),
        encapsulationKeyFingerprint: "5".repeat(64),
        removedVersion: 1,
      },
      ...atDeviceCap.devices,
    ],
  };
  expect(mismatch(pastDeviceCap, next)).toBe("device_cap_requires_root");
  expect(
    mismatch(pastDeviceCap, {
      ...next,
      devices: next.devices.filter((device) =>
        previous.head.devices.some((kept) => kept.deviceId === device.deviceId),
      ),
    }),
  ).toBeNull();

  // 2. Version headroom: devices stop at MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION.
  const atVersionCap: UserDeviceChainProgress = {
    ...previous,
    head: {
      ...previous.head,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
    },
    stateHashes: Array.from(
      { length: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION },
      (_, index) =>
        index === MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION - 1
          ? (previous.stateHashes.at(-1) ?? OTHER_HASH)
          : `6${index.toString(16).padStart(63, "0")}`,
    ),
  };
  const nextAtVersionHeadroom: UnsignedUserDeviceState = {
    ...next,
    version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
  };
  expect(mismatch(atVersionCap, nextAtVersionHeadroom)).toBe(
    "device_cap_requires_root",
  );
  expect(mismatch(atVersionCap, rootSigned(nextAtVersionHeadroom))).toBeNull();

  // 3. Key-epoch headroom: devices stop at MAX_DEVICE_SIGNED_USER_KEY_EPOCH.
  const atEpochCap: UserDeviceChainProgress = {
    ...previous,
    head: {
      ...previous.head,
      version: MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
      keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
      sealedUserKeyringHash: OTHER_HASH,
    },
    stateHashes: Array.from(
      { length: MAX_DEVICE_SIGNED_USER_KEY_EPOCH },
      (_, index) =>
        index === MAX_DEVICE_SIGNED_USER_KEY_EPOCH - 1
          ? (previous.stateHashes.at(-1) ?? OTHER_HASH)
          : `7${index.toString(16).padStart(63, "0")}`,
    ),
  };
  const nextAtEpochHeadroom: UnsignedUserDeviceState = {
    ...next,
    version: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
    keyEpoch: MAX_DEVICE_SIGNED_USER_KEY_EPOCH + 1,
    userEncryptionKeyFingerprint: "8".repeat(64),
    sealedUserKeyringHash: OTHER_HASH,
  };
  expect(mismatch(atEpochCap, nextAtEpochHeadroom)).toBe(
    "device_cap_requires_root",
  );
  expect(mismatch(atEpochCap, rootSigned(nextAtEpochHeadroom))).toBeNull();
});
