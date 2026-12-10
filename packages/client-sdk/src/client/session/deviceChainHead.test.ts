import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateUserDeviceKeys,
  KeyingVerificationError,
} from "@tearleads/crypto";
import {
  ChainServer,
  createUser,
  identityTrustDomain,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { compareServedChainHead } from "./deviceChainHead";
import { persistEnrolledDeviceIdentity } from "./deviceChainRead";
import {
  type DeviceEnrollmentInput,
  enrollUserDevice,
} from "./deviceEnrollment";

type Install = Awaited<
  ReturnType<Awaited<ReturnType<typeof createUser>>["install"]>
>;

/** Enrolls through `api`, recording each read and the keys it publishes. */
async function enrollCounting(
  install: Install,
  api: DeviceEnrollmentInput["api"],
  signInHead?: DeviceEnrollmentInput["signInHead"],
) {
  const chainReads: number[] = [];
  let keyReads = 0;
  const captured: { secrets: readonly Uint8Array[] | null } = { secrets: null };
  const outcome = await enrollUserDevice({
    ...install.input,
    api: {
      ...api,
      getUserDeviceChainResult: (userId, afterVersion, options) => {
        chainReads.push(afterVersion ?? 0);
        return api.getUserDeviceChainResult(userId, afterVersion, options);
      },
      getUserDeviceKeysResult: (options) => {
        keyReads += 1;
        return api.getUserDeviceKeysResult(options);
      },
    },
    onEnrolledKeyEpochSecrets: (secrets) => {
      captured.secrets = secrets;
    },
    signInHead,
  }).catch((error: unknown) => error);
  return { chainReads, keyReads, outcome, published: captured.secrets };
}

/** The root removes `deviceId`, which opens a new key epoch. */
async function removeByRoot(
  user: Awaited<ReturnType<typeof createUser>>,
  remover: Install,
  deviceId: string,
) {
  const progress = user.server.progress;
  if (!progress) throw new Error("missing chain");
  const revocation = await authorUserDeviceState({
    identity: user.identity,
    progress,
    addDevices: [],
    removeDeviceIds: [deviceId],
    keyEpochSecrets: [
      ...((await remover.held())?.keyEpochSecrets ?? []),
      createUserKeyEpochSecret(),
    ],
    signer: {
      kind: "root",
      signingPrivateKey:
        remover.input.rootSigningKeyPair?.signingPrivateKey ?? new Uint8Array(),
    },
    signedAt: new Date().toISOString(),
  });
  await user.server.api.commitUserDeviceStateResult(revocation.bundle);
}

test("an unchanged head confirms the enrollment with one small read", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("head-unchanged");
    await laptop.enroll();
    const first = await laptop.held();

    const again = await enrollCounting(laptop, user.server.api);

    expect(again.outcome).toEqual({
      status: "enrolled",
      deviceId: first?.deviceId ?? "",
    });
    // One page after the checkpoint, which holds no link; no keys read.
    expect(again.chainReads).toEqual([1]);
    expect(again.keyReads).toBe(0);
    expect(again.published).toEqual(first?.keyEpochSecrets ?? null);
    expect(await laptop.held()).toEqual(first);
    expect(user.server.commits).toBe(1);
  } finally {
    user.close();
  }
});

test("a head behind the checkpoint or forked at it is refused unread", async () => {
  const user = await createUser();
  const fork = new ChainServer(user.identity);
  try {
    const laptop = await user.install("head-refused-a");
    const phone = await user.install("head-refused-b");
    await laptop.enroll();
    const genesis = user.server.progress;
    await phone.enroll();
    await laptop.enroll();
    const held = await laptop.held();

    // The server contradicts itself: links past a head it calls unchanged.
    const padded = await enrollCounting(laptop, {
      ...user.server.api,
      getUserDeviceChainResult: async (userId) => {
        const page = await user.server.api.getUserDeviceChainResult(userId, 0);
        return page.ok
          ? { ok: true, data: { head: page.data.head, links: page.data.links } }
          : page;
      },
    });
    expect(padded.outcome).toHaveProperty("code", "equivocation");

    // The server forgets the pairing the laptop has already verified.
    user.server.bundles.pop();
    user.server.progress = genesis;
    const rolledBack = await enrollCounting(laptop, user.server.api);
    expect(rolledBack.outcome).toBeInstanceOf(KeyingVerificationError);
    expect(rolledBack.outcome).toHaveProperty("code", "rollback");
    expect(rolledBack).toMatchObject({ chainReads: [2], keyReads: 0 });

    // Another, equally well-signed chain of the same length.
    for (const name of ["head-refused-c", "head-refused-d"]) {
      await enrollUserDevice({
        ...(await user.install(name)).input,
        api: fork.api,
      });
    }
    const forked = await enrollCounting(laptop, fork.api);
    expect(forked.outcome).toHaveProperty("code", "equivocation");
    expect(forked).toMatchObject({ chainReads: [2], keyReads: 0 });

    // A refusal stores nothing and publishes no keys.
    expect(forked.published).toBeNull();
    expect(await laptop.held()).toEqual(held);
  } finally {
    user.close();
  }
});

test("a moved head is verified in full and its new key epoch adopted", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("head-moved-a");
    const phone = await user.install("head-moved-b");
    await laptop.enroll();
    await phone.enroll();
    await laptop.enroll();
    const phoneId = (await phone.held())?.deviceId ?? "";
    await removeByRoot(user, laptop, phoneId);

    const followed = await enrollCounting(laptop, user.server.api);

    expect(followed.outcome).toMatchObject({ status: "enrolled" });
    // The probe after version 2, then the whole chain, two links to a page.
    expect(followed.chainReads).toEqual([2, 0, 2]);
    expect(followed.keyReads).toBe(1);
    const stored = await laptop.held();
    expect(stored?.checkpoint).toMatchObject({ version: 3 });
    expect(stored?.keyEpochSecrets).toHaveLength(2);
    expect(followed.published).toEqual(stored?.keyEpochSecrets ?? null);
  } finally {
    user.close();
  }
});

test("an enrolled install the chain removed still learns of it", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("head-removed-a");
    const phone = await user.install("head-removed-b");
    await laptop.enroll();
    await phone.enroll();
    const phoneId = (await phone.held())?.deviceId ?? "";
    await removeByRoot(user, laptop, phoneId);

    const removed = await enrollCounting(phone, user.server.api);

    expect(removed.outcome).toEqual({ status: "removed", deviceId: phoneId });
    expect(removed.chainReads[0]).toBe(2);
    expect(removed.published).toBeNull();
    expect(await phone.stored()).toMatchObject({
      status: "removed",
      deviceId: phoneId,
    });
  } finally {
    user.close();
  }
});

test("a head the sign-in reported stands in for the first read", async () => {
  const user = await createUser();
  const fork = new ChainServer(user.identity);
  try {
    const laptop = await user.install("head-reported-a");
    const phone = await user.install("head-reported-b");
    await laptop.enroll();
    const genesis = (await laptop.held())?.checkpoint;
    await phone.enroll();
    await laptop.enroll();
    const held = await laptop.held();
    if (!genesis || !held?.checkpoint) throw new Error("missing checkpoint");

    // Unchanged: confirmed without a request.
    const unchanged = await enrollCounting(
      laptop,
      user.server.api,
      held.checkpoint,
    );
    expect(unchanged.outcome).toMatchObject({ status: "enrolled" });
    expect(unchanged).toMatchObject({ chainReads: [], keyReads: 0 });
    expect(unchanged.published).toEqual(held.keyEpochSecrets);

    // Another state at the checkpoint's version: refused unread.
    const forked = await enrollCounting(laptop, fork.api, {
      ...held.checkpoint,
      stateHash: "0".repeat(64),
    });
    expect(forked.outcome).toHaveProperty("code", "equivocation");
    expect(forked).toMatchObject({ chainReads: [], keyReads: 0 });
    expect(forked.published).toBeNull();

    // Behind the checkpoint: the sign-in read its head before a state this
    // database has since stored, so it is not a rollback. The server is asked
    // again, and its answer decides.
    const stale = await enrollCounting(laptop, user.server.api, genesis);
    expect(stale.outcome).toMatchObject({ status: "enrolled" });
    expect(stale).toMatchObject({ chainReads: [2], keyReads: 0 });
    const rolledBack = await enrollCounting(
      laptop,
      {
        ...user.server.api,
        getUserDeviceChainResult: async () => ({
          ok: true,
          data: { head: genesis, links: [] },
        }),
      },
      genesis,
    );
    expect(rolledBack.outcome).toHaveProperty("code", "rollback");
    expect(rolledBack.published).toBeNull();

    // Past the checkpoint: the chain is read in full, with no probe first.
    await removeByRoot(user, laptop, (await phone.held())?.deviceId ?? "");
    const head = user.server.progress;
    if (!head) throw new Error("missing chain");
    const moved = await enrollCounting(laptop, user.server.api, {
      stateHash: head.stateHashes.at(-1) ?? "",
      userId: head.userId,
      version: head.head.version,
    });
    expect(moved.outcome).toMatchObject({ status: "enrolled" });
    expect(moved).toMatchObject({ chainReads: [0, 2], keyReads: 1 });
    expect((await laptop.held())?.keyEpochSecrets).toHaveLength(2);
  } finally {
    user.close();
  }
});

test("a sign-in that ended while the head was read publishes no keys", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("head-ended");
    await laptop.enroll();
    let current = true;
    let published = false;
    const outcome = await enrollUserDevice({
      ...laptop.input,
      api: {
        ...user.server.api,
        getUserDeviceChainResult: async (...args) => {
          const page = await user.server.api.getUserDeviceChainResult(...args);
          current = false;
          return page;
        },
      },
      isCurrent: () => current,
      onEnrolledKeyEpochSecrets: () => {
        published = true;
      },
    });
    expect(outcome).toEqual({ status: "superseded" });
    expect(published).toBe(false);
  } finally {
    user.close();
  }
});

test("another user's head settles nothing about a checkpoint", () => {
  const checkpoint = {
    stateHash: "a".repeat(64),
    userId: crypto.randomUUID(),
    version: 2,
  };
  const head = { ...checkpoint, userId: crypto.randomUUID() };
  expect(compareServedChainHead(checkpoint, { head, linkCount: 0 })).toBe(
    "moved",
  );
  expect(
    compareServedChainHead(checkpoint, { head: checkpoint, linkCount: 0 }),
  ).toBe("unchanged");
  expect(
    compareServedChainHead(checkpoint, {
      head: { ...checkpoint, version: 3, stateHash: "b".repeat(64) },
      linkCount: 0,
    }),
  ).toBe("moved");
});

test("an enrollment is stored only for keys the verified chain holds", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("head-writer");
    await laptop.enroll();
    const stored = await laptop.held();
    const progress = user.server.progress;
    if (stored?.status !== "enrolled" || !progress) {
      throw new Error("missing enrollment");
    }
    const { execSql } = laptop.input;
    const persist = (deviceKeys: ReturnType<typeof generateUserDeviceKeys>) =>
      persistEnrolledDeviceIdentity({
        database: { execSql, status: "ready" },
        deviceKeys,
        execSql,
        identityTrustDomain,
        keyEpochSecrets: stored.keyEpochSecrets,
        pinLocalUserIdentity: async () => undefined,
        progress,
        rootFingerprint: "",
        rootRecoveryPublicKey: user.identity.rootRecoveryPublicKey,
        rootSigningPublicKey: user.identity.rootSigningPublicKey,
        userId: user.identity.userId,
      }).catch((error: unknown) => error);

    // The chain's device id under keys the chain does not name for it.
    const refused = await persist({
      ...generateUserDeviceKeys(),
      deviceId: stored.deviceId,
    });
    expect(refused).toHaveProperty("code", "signer_mismatch");
    expect(await laptop.held()).toEqual(stored);

    expect(await persist(stored)).toMatchObject({ version: 1 });
    expect(await laptop.held()).toEqual(stored);
  } finally {
    user.close();
  }
});
