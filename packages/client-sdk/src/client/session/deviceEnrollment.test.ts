import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
} from "@tearleads/crypto";
import {
  createUser,
  failure,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { createExecSql } from "../../data/sqlite/sqlExec";
import { enrollUserDevice } from "./deviceEnrollment";

test("the first install writes genesis and keeps its keys locally", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("genesis");
    const outcome = await laptop.enroll();
    const stored = await laptop.held();

    expect(outcome).toEqual({
      status: "enrolled",
      deviceId: stored?.deviceId ?? "",
    });
    expect(user.server.progress?.head).toMatchObject({
      version: 1,
      signerKind: "root",
    });
    expect(user.server.progress?.head.devices.map((d) => d.deviceId)).toEqual([
      stored?.deviceId ?? "",
    ]);
    expect(stored?.keyEpochSecrets).toHaveLength(1);
    expect(stored?.checkpoint).toMatchObject({ version: 1 });
  } finally {
    user.close();
  }
});

test("signing in again verifies the chain and commits nothing", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("again");
    await laptop.enroll();
    const first = await laptop.held();
    const outcome = await laptop.enroll();

    expect(outcome).toEqual({
      status: "enrolled",
      deviceId: first?.deviceId ?? "",
    });
    expect(user.server.commits).toBe(1);
    expect(await laptop.held()).toEqual(first);
  } finally {
    user.close();
  }
});

test("a second install is added by the root and reads the key epoch", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("first");
    const phone = await user.install("second");
    await laptop.enroll();
    await phone.enroll();
    const [first, second] = [await laptop.held(), await phone.held()];

    expect(user.server.progress?.head).toMatchObject({
      version: 2,
      keyEpoch: 1,
    });
    expect(second?.deviceId).not.toBe(first?.deviceId);
    expect(second?.keyEpochSecrets).toEqual(first?.keyEpochSecrets ?? []);
    // The laptop's next sign-in advances its checkpoint past the pairing.
    await laptop.enroll();
    expect((await laptop.held())?.checkpoint).toMatchObject({ version: 2 });
  } finally {
    user.close();
  }
});

test("two installs enrolling at once both end up in the chain", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("race-a");
    const phone = await user.install("race-b");
    // The phone's genesis lands while the laptop is about to commit its own.
    user.server.beforeNextCommit = () => phone.enroll();
    expect((await laptop.enroll()).status).toBe("enrolled");

    expect(user.server.progress?.head.devices).toHaveLength(2);
    expect(user.server.commits).toBe(3);
  } finally {
    user.close();
  }
});

test("an unreachable server defers enrollment without an error", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("offline");
    user.server.offline = true;
    expect(await laptop.enroll()).toMatchObject({ status: "unavailable" });
    expect(await laptop.held()).toBeNull();
    user.server.offline = false;
    expect((await laptop.enroll()).status).toBe("enrolled");
  } finally {
    user.close();
  }
});

test("a sign-in that ends before the commit keeps its keys for the next", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("ended");
    // The sign-in ends once the pending device keys are in the database,
    // which is before the state naming them is sent.
    let current = true;
    let inserted = false;
    const outcome = await enrollUserDevice({
      ...laptop.input,
      execSql: createExecSql({
        async exec({ sql, bind, rowMode }) {
          const rows = await laptop.input.execSql(
            sql,
            bind,
            rowMode ? { rowMode } : {},
          );
          if (/insert into "user_device_enrollments"/i.test(sql)) {
            inserted = true;
          } else if (inserted && /^\s*commit/i.test(sql)) {
            current = false;
          }
          return { rows };
        },
      }),
      isCurrent: () => current,
    });
    const pending = await laptop.held();
    expect(outcome).toEqual({ status: "superseded" });
    expect(pending).toMatchObject({ status: "pending", checkpoint: null });
    expect(user.server.commits).toBe(0);

    // The next sign-in sends the same keys: no second device, no orphan.
    expect(await laptop.enroll()).toEqual({
      status: "enrolled",
      deviceId: pending?.deviceId ?? "",
    });
    expect(user.server.progress?.devices.map((d) => d.deviceId)).toEqual([
      pending?.deviceId ?? "",
    ]);
    expect((await laptop.held())?.status).toBe("enrolled");
  } finally {
    user.close();
  }
});

test("a commit whose response is lost is confirmed, not repeated", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("lost-response");
    const first = await enrollUserDevice({
      ...laptop.input,
      api: {
        ...user.server.api,
        commitUserDeviceStateResult: async (bundle) => {
          await user.server.api.commitUserDeviceStateResult(bundle);
          return failure(503);
        },
      },
    });
    expect(first).toMatchObject({ status: "unavailable" });
    expect((await laptop.held())?.status).toBe("pending");

    expect((await laptop.enroll()).status).toBe("enrolled");
    expect(user.server.commits).toBe(1);
    expect(user.server.progress?.devices).toHaveLength(1);
  } finally {
    user.close();
  }
});

test("a pending enrollment whose commit landed and was revoked moves to removed", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("pending-revoked-a");
    const phone = await user.install("pending-revoked-b");
    await laptop.enroll();

    // The phone's commit lands on the server, but the response is lost so the
    // local database keeps the enrollment as `pending`.
    const first = await enrollUserDevice({
      ...phone.input,
      api: {
        ...user.server.api,
        commitUserDeviceStateResult: async (bundle) => {
          await user.server.api.commitUserDeviceStateResult(bundle);
          return failure(503);
        },
      },
    });
    expect(first).toMatchObject({ status: "unavailable" });
    const pending = await phone.held();
    expect(pending?.status).toBe("pending");
    const progress = user.server.progress;
    if (!pending || !progress) throw new Error("missing pending enrollment");

    // Another device (or root) revokes the phone before its next sign-in.
    const secrets = (await laptop.held())?.keyEpochSecrets ?? [];
    const revocation = await authorUserDeviceState({
      identity: user.identity,
      progress,
      addDevices: [],
      removeDeviceIds: [pending.deviceId],
      keyEpochSecrets: [...secrets, createUserKeyEpochSecret()],
      signer: {
        kind: "root",
        signingPrivateKey:
          laptop.input.rootSigningKeyPair?.signingPrivateKey ??
          new Uint8Array(),
      },
      signedAt: new Date().toISOString(),
    });
    await user.server.api.commitUserDeviceStateResult(revocation.bundle);

    const commitsBefore = user.server.commits;
    const outcome = { status: "removed", deviceId: pending.deviceId } as const;
    expect(await phone.enroll()).toEqual(outcome);
    expect(await phone.stored()).toMatchObject(outcome);
    const [row] = await phone.input.execSql(
      "SELECT status, signing_private_key, encapsulation_secret_key, key_epoch_secrets FROM user_device_enrollments",
    );
    expect(row).toEqual({
      status: "removed",
      signing_private_key: "",
      encapsulation_secret_key: "",
      key_epoch_secrets: "[]",
    });
    // Subsequent sign-ins stay removed and do not re-enroll the device.
    expect(await phone.enroll()).toEqual(outcome);
    expect(user.server.commits).toBe(commitsBefore);
  } finally {
    user.close();
  }
});

test("an install the chain removed erases its secrets and stays removed", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("removed-a");
    const phone = await user.install("removed-b");
    await laptop.enroll();
    await phone.enroll();
    const removed = await phone.held();
    const progress = user.server.progress;
    if (!removed || !progress) throw new Error("missing enrollment");
    // The root removes the phone, which opens a new key epoch.
    const secrets = (await laptop.held())?.keyEpochSecrets ?? [];
    const revocation = await authorUserDeviceState({
      identity: user.identity,
      progress,
      addDevices: [],
      removeDeviceIds: [removed.deviceId],
      keyEpochSecrets: [...secrets, createUserKeyEpochSecret()],
      signer: {
        kind: "root",
        signingPrivateKey:
          laptop.input.rootSigningKeyPair?.signingPrivateKey ??
          new Uint8Array(),
      },
      signedAt: new Date().toISOString(),
    });
    await user.server.api.commitUserDeviceStateResult(revocation.bundle);

    const outcome = { status: "removed", deviceId: removed.deviceId } as const;
    expect(await phone.enroll()).toEqual(outcome);
    expect(await phone.stored()).toMatchObject(outcome);
    // Signing in again does not enroll the removed install afresh.
    const commits = user.server.commits;
    expect(await phone.enroll()).toEqual(outcome);
    expect(user.server.commits).toBe(commits);
    // The laptop follows the rotation.
    await laptop.enroll();
    expect((await laptop.held())?.keyEpochSecrets).toHaveLength(2);
  } finally {
    user.close();
  }
});

test("a server that never reaches its head cannot hold a sign-in", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("stuck");
    await laptop.enroll();
    const stuck = (links: "none" | "repeated") =>
      enrollUserDevice({
        ...laptop.input,
        api: {
          ...user.server.api,
          getUserDeviceChainResult: async (userId) => {
            const page = await user.server.api.getUserDeviceChainResult(userId);
            if (!page.ok || !page.data.head) return page;
            return {
              ok: true,
              data: {
                head: { ...page.data.head, version: 9 },
                links: links === "none" ? [] : page.data.links,
              },
            };
          },
        },
      });
    expect(await stuck("none")).toMatchObject({ status: "unavailable" });
    expect(await stuck("repeated")).toMatchObject({ status: "unavailable" });
  } finally {
    user.close();
  }
});
