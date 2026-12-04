import { expect, test } from "bun:test";
import {
  generateUserDeviceKeys,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { createMockRequestFailure } from "@tearleads/test-utils";
import {
  createUser,
  identityTrustDomain,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import {
  loadPendingPersonalOrgRotation,
  saveUserDeviceEnrollment,
} from "../../data/trustedUserIdentity";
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
      thisInstall: false,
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
    expect(await phone.stored()).toMatchObject({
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
      thisInstall: true,
    });
    expect(await laptop.stored()).toMatchObject({
      status: "removed",
      deviceId: laptopId,
    });
    expect(await listUserDevices(laptop.input)).toMatchObject([
      { deviceId: phoneId, isThisInstall: false },
    ]);
    // Removed and asked again: nothing to remove, and nothing held to say so.
    await expect(removeUserDevice(laptop.input, laptopId)).resolves.toEqual({
      status: "not_active",
    });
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
      thisInstall: false,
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

test("a removal stands when the install's own record of it cannot be written", async () => {
  const { laptop, laptopId, phoneId, user } = await twoInstalls("unrecorded");
  try {
    // The sign-in ends once the removal is committed, before it is recorded.
    let ended = false;
    user.server.beforeNextCommit = async () => {
      queueMicrotask(() => {
        ended = true;
      });
    };
    const outcome = await removeUserDevice(
      { ...laptop.input, isCurrent: () => !ended },
      phoneId,
    );
    expect(outcome.status).toBe("removed");
    expect(user.server.progress?.head.version).toBe(3);
    // The next sign-in's enrollment reads the chain and catches up.
    await expect(laptop.enroll()).resolves.toEqual({
      status: "enrolled",
      deviceId: laptopId,
    });
    expect((await laptop.held())?.checkpoint).toMatchObject({ version: 3 });
  } finally {
    user.close();
  }
});

test("a chain that undoes this install's removal is refused", async () => {
  const { laptop, laptopId, phone, user } = await twoInstalls("undone");
  try {
    const before = [...user.server.bundles];
    await removeUserDevice(laptop.input, laptopId);
    expect(await laptop.stored()).toMatchObject({ status: "removed" });
    // The server goes back to the chain that still held the laptop.
    user.server.bundles.length = 0;
    user.server.progress = null;
    for (const bundle of before) {
      await user.server.api.commitUserDeviceStateResult(bundle);
    }
    await expect(listUserDevices(laptop.input)).rejects.toBeInstanceOf(
      KeyingVerificationError,
    );
    // Another install, which never saw the removal, has nothing to compare.
    expect(await listUserDevices(phone.input)).toHaveLength(2);
  } finally {
    user.close();
  }
});

test("a removed install trusts only a chain that records its removal", async () => {
  const { laptop, laptopId, user } = await twoInstalls("unrecorded-removal");
  try {
    const before = [...user.server.bundles];
    await removeUserDevice(laptop.input, laptopId);
    const serve = async (bundles: typeof before) => {
      user.server.bundles.length = 0;
      user.server.progress = null;
      for (const bundle of bundles) {
        await user.server.api.commitUserDeviceStateResult(bundle);
      }
    };
    // No chain at all, and a chain from before the laptop was ever added.
    await serve([]);
    await expect(listUserDevices(laptop.input)).rejects.toBeInstanceOf(
      KeyingVerificationError,
    );
    await expect(
      removeUserDevice(laptop.input, crypto.randomUUID()),
    ).rejects.toBeInstanceOf(KeyingVerificationError);
    await serve(before.slice(0, 1));
    const [genesis] = before;
    if (!genesis) throw new Error("expected a genesis");
    // The genesis names the laptop as active: that is no record either.
    await expect(listUserDevices(laptop.input)).rejects.toBeInstanceOf(
      KeyingVerificationError,
    );
  } finally {
    user.close();
  }
});

test("an install another device already removed erases its keys instead of taking new ones", async () => {
  const { laptop, laptopId, phone, phoneId, user } = await twoInstalls("gone");
  try {
    const tablet = await user.install("gone-tablet");
    await tablet.enroll();
    const tabletId = (await tablet.held())?.deviceId ?? "";
    // The phone removes the laptop, which has not signed in since and still
    // believes it is enrolled. On a root-key session it removes the tablet.
    await removeUserDevice(phone.input, laptopId);
    expect((await laptop.held())?.status).toBe("enrolled");
    await expect(removeUserDevice(laptop.input, tabletId)).resolves.toEqual({
      status: "removed",
      thisInstall: true,
    });
    expect(await laptop.stored()).toMatchObject({
      status: "removed",
      deviceId: laptopId,
    });
    expect(await listUserDevices(phone.input)).toMatchObject([
      { deviceId: phoneId, isThisInstall: true },
    ]);
  } finally {
    user.close();
  }
});

test("an install that removes itself knows it even if it cannot record it", async () => {
  const { laptop, laptopId, user } = await twoInstalls("self-unrecorded");
  try {
    // Removing itself ends its own session before the record is written.
    let ended = false;
    user.server.beforeNextCommit = async () => {
      queueMicrotask(() => {
        ended = true;
      });
    };
    await expect(
      removeUserDevice({ ...laptop.input, isCurrent: () => !ended }, laptopId),
    ).resolves.toEqual({ status: "removed", thisInstall: true });
    // The next sign-in's enrollment finds the removal and erases the keys.
    expect((await laptop.held())?.status).toBe("enrolled");
    await expect(laptop.enroll()).resolves.toEqual({
      status: "removed",
      deviceId: laptopId,
    });
  } finally {
    user.close();
  }
});

test("an install still waiting to enroll stays waiting when it removes a device", async () => {
  const { laptopId, phoneId, user } = await twoInstalls("pending");
  try {
    // A third install made its keys and has not reached the chain yet.
    const tablet = await user.install("pending-tablet");
    const keys = generateUserDeviceKeys();
    await saveUserDeviceEnrollment(
      tablet.input.execSql,
      { identityTrustDomain, userId: tablet.input.userId },
      {
        ...keys,
        status: "pending",
        keyEpochSecrets: [crypto.getRandomValues(new Uint8Array(32))],
        checkpoint: null,
      },
      () => {},
    );
    const pending = await tablet.held();
    expect(pending?.status).toBe("pending");

    await expect(removeUserDevice(tablet.input, phoneId)).resolves.toEqual({
      status: "removed",
      thisInstall: false,
    });
    expect(await tablet.held()).toEqual(pending);
    // It still lists the chain, and still enrolls.
    expect(await listUserDevices(tablet.input)).toMatchObject([
      { deviceId: laptopId, isThisInstall: false },
    ]);
    await expect(tablet.enroll()).resolves.toMatchObject({
      status: "enrolled",
    });
  } finally {
    user.close();
  }
});

test("a lost response after the server commits a removal still leaves the pending personal-org rotation marker on disk", async () => {
  const { laptop, phoneId, user } = await twoInstalls("lost-response");
  try {
    const scope = { identityTrustDomain, userId: laptop.input.userId };
    const lossyApi = {
      ...laptop.input.api,
      commitUserDeviceStateResult: async (
        bundle: Parameters<
          typeof laptop.input.api.commitUserDeviceStateResult
        >[0],
      ) => {
        // Server commits the removal, then the network drops before reply.
        const committed =
          await laptop.input.api.commitUserDeviceStateResult(bundle);
        expect(committed.ok).toBe(true);
        return createMockRequestFailure({
          kind: "network",
          message: "connection reset",
          status: null,
        });
      },
    };
    const outcome = await removeUserDevice(
      { ...laptop.input, api: lossyApi },
      phoneId,
    );
    expect(outcome.status).toBe("unavailable");
    expect(
      await loadPendingPersonalOrgRotation(laptop.input.execSql, scope),
    ).toBe(2);
  } finally {
    user.close();
  }
});
