import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createUser } from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { listUserDevices, removeUserDevice } from "./deviceManagement";

/** A user whose laptop and phone are both enrolled. */
async function twoInstalls(name: string) {
  const user = await createUser();
  const laptop = await user.install(`${name}-laptop`);
  const phone = await user.install(`${name}-phone`);
  await laptop.enroll();
  await phone.enroll();
  // The laptop enrolled first, so it has to learn of the phone's state.
  await laptop.enroll();
  const id = async (install: typeof laptop) => {
    const held = await install.held();
    if (!held) throw new Error("the install is not enrolled");
    return held.deviceId;
  };
  return {
    laptop,
    laptopId: await id(laptop),
    phone,
    phoneId: await id(phone),
    user,
  };
}

test("a user's devices are listed oldest first, naming this install", async () => {
  const { laptop, laptopId, phone, phoneId, user } = await twoInstalls("list");
  try {
    expect(await listUserDevices(laptop.input)).toMatchObject([
      { deviceId: laptopId, isThisInstall: true },
      { deviceId: phoneId, isThisInstall: false },
    ]);
    expect(await listUserDevices(phone.input)).toMatchObject([
      { deviceId: laptopId, isThisInstall: false },
      { deviceId: phoneId, isThisInstall: true },
    ]);
  } finally {
    user.close();
  }
});

test("removing a device drops it and starts a key epoch it cannot open", async () => {
  const { laptop, laptopId, phone, phoneId, user } =
    await twoInstalls("remove");
  try {
    const before = await laptop.held();
    await expect(removeUserDevice(laptop.input, phoneId)).resolves.toEqual({
      status: "removed",
    });
    expect(await listUserDevices(laptop.input)).toMatchObject([
      { deviceId: laptopId, isThisInstall: true },
    ]);
    const { progress } = user.server;
    expect(progress?.head.version).toBe(3);
    expect(progress?.head.keyEpoch).toBe(2);
    // The remover holds the new epoch's secret and the new head.
    const after = await laptop.held();
    expect(after?.status).toBe("enrolled");
    expect(after?.keyEpochSecrets).toHaveLength(2);
    expect(after?.keyEpochSecrets[0]).toEqual(
      before?.keyEpochSecrets[0] ?? new Uint8Array(),
    );
    expect(after?.checkpoint).toMatchObject({ version: 3 });
    // The removed install finds its removal at its next enrollment and keeps
    // nothing.
    await expect(phone.enroll()).resolves.toEqual({
      status: "removed",
      deviceId: phoneId,
    });
    expect(await phone.stored()).toEqual({
      status: "removed",
      deviceId: phoneId,
    });
  } finally {
    user.close();
  }
});

test("an install that removes itself forgets its keys", async () => {
  const { laptop, laptopId, phoneId, user } = await twoInstalls("self");
  try {
    await expect(removeUserDevice(laptop.input, laptopId)).resolves.toEqual({
      status: "removed",
    });
    expect(await laptop.stored()).toEqual({
      status: "removed",
      deviceId: laptopId,
    });
    expect(await listUserDevices(laptop.input)).toMatchObject([
      { deviceId: phoneId, isThisInstall: false },
    ]);
  } finally {
    user.close();
  }
});

test("there is nothing to remove for an unknown or already removed device", async () => {
  const { laptop, phoneId, user } = await twoInstalls("absent");
  try {
    const commits = user.server.commits;
    await expect(
      removeUserDevice(laptop.input, crypto.randomUUID()),
    ).resolves.toEqual({ status: "not_active" });
    await removeUserDevice(laptop.input, phoneId);
    await expect(removeUserDevice(laptop.input, phoneId)).resolves.toEqual({
      status: "not_active",
    });
    expect(user.server.commits).toBe(commits + 1);
  } finally {
    user.close();
  }
});

test("a removal that loses a race to another commit reads again and lands", async () => {
  const { laptop, phoneId, user } = await twoInstalls("race");
  try {
    const tablet = await user.install("race-tablet");
    // Another install enrolls between this removal's read and its commit.
    user.server.beforeNextCommit = () => tablet.enroll();
    await expect(removeUserDevice(laptop.input, phoneId)).resolves.toEqual({
      status: "removed",
    });
    const devices = await listUserDevices(laptop.input);
    expect(devices).toHaveLength(2);
    expect(devices.map((device) => device.deviceId)).not.toContain(phoneId);
    expect(user.server.progress?.head.version).toBe(4);
  } finally {
    user.close();
  }
});

test("an unreachable server is an outcome, and nothing local changes", async () => {
  const { laptop, phoneId, user } = await twoInstalls("offline");
  try {
    const before = await laptop.held();
    user.server.offline = true;
    const outcome = await removeUserDevice(laptop.input, phoneId);
    expect(outcome.status).toBe("unavailable");
    expect(await laptop.held()).toEqual(before);
    await expect(listUserDevices(laptop.input)).rejects.toThrow();
  } finally {
    user.close();
  }
});

test("a chain rolled back behind this install's checkpoint is refused", async () => {
  const { laptop, phoneId, user } = await twoInstalls("rollback");
  try {
    user.server.bundles.pop();
    user.server.progress = null;
    // Rebuild the server's progress for the shortened chain.
    const [first] = user.server.bundles;
    if (!first) throw new Error("expected a genesis");
    user.server.bundles.length = 0;
    await user.server.api.commitUserDeviceStateResult(first);
    await expect(
      removeUserDevice(laptop.input, phoneId),
    ).rejects.toBeInstanceOf(KeyingVerificationError);
    await expect(listUserDevices(laptop.input)).rejects.toBeInstanceOf(
      KeyingVerificationError,
    );
  } finally {
    user.close();
  }
});
