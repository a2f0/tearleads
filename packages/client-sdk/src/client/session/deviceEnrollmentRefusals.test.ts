import { expect, test } from "bun:test";
import {
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { saveUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { enrollUserDevice } from "./deviceEnrollment";

import {
  ChainServer,
  createUser,
  failure,
  identityTrustDomain,
} from "./deviceEnrollment.testFixtures";

test("a chain served under another root identity is refused", async () => {
  const user = await createUser();
  const other = await createUser();
  try {
    const laptop = await user.install("foreign-a");
    await (await other.install("foreign-b")).enroll();
    const refused = await enrollUserDevice({
      ...laptop.input,
      api: other.server.api,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(KeyingVerificationError);
    expect(await laptop.stored()).toBeNull();
  } finally {
    user.close();
    other.close();
  }
});

test("a chain rolled back behind the checkpoint is refused", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("rollback-a");
    const phone = await user.install("rollback-b");
    await laptop.enroll();
    const genesis = user.server.progress;
    await phone.enroll();
    await laptop.enroll();
    // The server forgets the pairing the laptop has already verified.
    user.server.bundles.pop();
    user.server.progress = genesis;
    const rolledBack = await laptop.enroll().catch((error: unknown) => error);
    expect(rolledBack).toBeInstanceOf(KeyingVerificationError);
    expect(rolledBack).toHaveProperty("code", "rollback");
    // Nor may the chain vanish altogether.
    user.server.bundles.length = 0;
    user.server.progress = null;
    const vanished = await laptop.enroll().catch((error: unknown) => error);
    expect(vanished).toHaveProperty("code", "rollback");
  } finally {
    user.close();
  }
});

test("a commit landing between the chain and key reads is read again", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("moved-a");
    const phone = await user.install("moved-b");
    await laptop.enroll();
    // The phone pairs after the laptop read the chain and before it reads
    // the head's keys, so the keys belong to a newer head.
    let interleaved = false;
    const outcome = await enrollUserDevice({
      ...laptop.input,
      api: {
        ...user.server.api,
        getUserDeviceKeysResult: async () => {
          if (!interleaved) {
            interleaved = true;
            await phone.enroll();
          }
          return user.server.api.getUserDeviceKeysResult();
        },
      },
    });
    expect(outcome.status).toBe("enrolled");
    expect((await laptop.stored())?.checkpoint).toMatchObject({ version: 2 });
  } finally {
    user.close();
  }
});

test("a chain that keeps changing ends as unavailable", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("exhausted");
    let commits = 0;
    const outcome = await enrollUserDevice({
      ...laptop.input,
      api: {
        ...user.server.api,
        commitUserDeviceStateResult: async () => {
          commits += 1;
          return failure(409);
        },
      },
    });
    expect(outcome).toMatchObject({ status: "unavailable" });
    expect(commits).toBe(3);
  } finally {
    user.close();
  }
});

test("a fork of the checkpointed chain is refused", async () => {
  const user = await createUser();
  const fork = new ChainServer(user.identity);
  try {
    const laptop = await user.install("fork-a");
    await laptop.enroll();
    // Another, equally well-signed genesis for the same root identity.
    await enrollUserDevice({
      ...(await user.install("fork-b")).input,
      api: fork.api,
    });
    const refused = await enrollUserDevice({
      ...laptop.input,
      api: fork.api,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(KeyingVerificationError);
    expect(refused).toHaveProperty("code", "equivocation");
  } finally {
    user.close();
  }
});

test("a device id the chain names under other keys is refused", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("other-keys");
    await laptop.enroll();
    const stored = await laptop.stored();
    if (!stored) throw new Error("missing enrollment");
    await saveUserDeviceEnrollment(
      laptop.input.execSql,
      { identityTrustDomain, userId: user.identity.userId },
      { ...stored, signingKeyPair: generateSigningSeedAndKeyPair() },
      () => {},
    );
    const refused = await laptop.enroll().catch((error: unknown) => error);
    expect(refused).toHaveProperty("code", "signer_mismatch");
  } finally {
    user.close();
  }
});
