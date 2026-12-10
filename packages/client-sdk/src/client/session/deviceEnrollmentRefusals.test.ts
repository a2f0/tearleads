import { expect, test } from "bun:test";
import {
  generateSigningSeedAndKeyPair,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import {
  ChainServer,
  createUser,
  failure,
  identityTrustDomain,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { DatabaseUnavailableError } from "../../data/sqlite/availability/databaseUnavailable";
import { createExecSql } from "../../data/sqlite/sqlExec";
import { LocalSchemaMigrationLockTimeoutError } from "../../data/sqlite/sqlSchema";
import {
  mayReplaceUserDeviceEnrollment,
  saveUserDeviceEnrollment,
  UserDeviceEnrollmentConflictError,
} from "../../data/trustedUserIdentity";
import { enrollUserDevice } from "./deviceEnrollment";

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
    expect(await laptop.held()).toBeNull();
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
    // The head moves past the laptop's checkpoint, so its next sign-in reads
    // the chain and the head's keys.
    await (await user.install("moved-c")).enroll();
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
    expect((await laptop.held())?.checkpoint).toMatchObject({ version: 3 });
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
    const stored = await laptop.held();
    if (stored?.status !== "enrolled") throw new Error("missing enrollment");
    await saveUserDeviceEnrollment(
      laptop.input.execSql,
      { identityTrustDomain, userId: user.identity.userId },
      { ...stored, signingKeyPair: generateSigningSeedAndKeyPair() },
      () => {},
    );
    // No writer stores such a row, so an unchanged head is not read again;
    // the chain is checked against the held keys whenever it is.
    await (await user.install("other-keys-peer")).enroll();
    const refused = await laptop.enroll().catch((error: unknown) => error);
    expect(refused).toHaveProperty("code", "signer_mismatch");
  } finally {
    user.close();
  }
});

test("two sign-ins sharing one database enroll one device", async () => {
  const user = await createUser();
  try {
    const tab = await user.install("two-tabs");
    // Both read an empty table and generate their own keys; the second to
    // store finds the first's row and carries on with those keys.
    const outcomes = await Promise.all([tab.enroll(), tab.enroll()]);

    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "enrolled",
      "enrolled",
    ]);
    const stored = await tab.held();
    expect(user.server.progress?.devices.map((d) => d.deviceId)).toEqual([
      stored?.deviceId ?? "",
    ]);
    expect(stored?.status).toBe("enrolled");
  } finally {
    user.close();
  }
});

test("a stored enrollment only moves forward", () => {
  const hash = "a".repeat(64);
  const pending = {
    status: "pending",
    deviceId: "a",
    chainVersion: 0,
    chainStateHash: "",
  };
  const enrolled = {
    ...pending,
    status: "enrolled",
    chainVersion: 3,
    chainStateHash: hash,
  };
  const allowed = mayReplaceUserDeviceEnrollment;

  expect(allowed(null, pending)).toBe(true);
  expect(allowed(pending, pending)).toBe(true);
  expect(allowed(pending, enrolled)).toBe(true);
  expect(allowed(enrolled, enrolled)).toBe(true);
  expect(
    allowed(enrolled, {
      ...enrolled,
      chainVersion: 4,
      chainStateHash: "b".repeat(64),
    }),
  ).toBe(true);
  expect(allowed(enrolled, { ...enrolled, status: "removed" })).toBe(true);
  // Never another device's keys, an enrollment undone, an older checkpoint,
  // another state at a version already held, or anything out of removed.
  expect(allowed(enrolled, { ...enrolled, deviceId: "b" })).toBe(false);
  expect(allowed(enrolled, { ...enrolled, status: "pending" })).toBe(false);
  expect(allowed(enrolled, { ...enrolled, chainVersion: 2 })).toBe(false);
  expect(
    allowed(enrolled, { ...enrolled, chainStateHash: "b".repeat(64) }),
  ).toBe(false);
  expect(allowed({ ...enrolled, status: "removed" }, enrolled)).toBe(false);
  expect(allowed(null, { ...enrolled, status: "removed" })).toBe(false);
});

test("a removed enrollment cannot be written over", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("resurrect");
    await laptop.enroll();
    const stored = await laptop.held();
    if (!stored) throw new Error("missing enrollment");
    const scope = { identityTrustDomain, userId: user.identity.userId };
    await saveUserDeviceEnrollment(
      laptop.input.execSql,
      scope,
      { status: "removed", deviceId: stored.deviceId },
      () => {},
    );
    const refused = await saveUserDeviceEnrollment(
      laptop.input.execSql,
      scope,
      stored,
      () => {},
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(UserDeviceEnrollmentConflictError);
    expect(await laptop.stored()).toMatchObject({
      status: "removed",
      deviceId: stored.deviceId,
    });
    expect(await laptop.enroll()).toMatchObject({ status: "removed" });
  } finally {
    user.close();
  }
});

test("a write is not committed for a sign-in that ended during it", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("guarded");
    await laptop.enroll();
    const stored = await laptop.held();
    if (stored?.status !== "enrolled") throw new Error("missing");
    // Current when the write starts, ended by the time it would commit.
    let checks = 0;
    const refused = await saveUserDeviceEnrollment(
      laptop.input.execSql,
      { identityTrustDomain, userId: user.identity.userId },
      { status: "removed", deviceId: stored.deviceId },
      () => {
        checks += 1;
        if (checks > 2) throw new Error("the sign-in ended");
      },
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect((await laptop.held())?.status).toBe("enrolled");
  } finally {
    user.close();
  }
});

test("a refused commit and an inconsistent page end as unavailable", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("refused");
    const refusedCommit = await enrollUserDevice({
      ...laptop.input,
      api: {
        ...user.server.api,
        commitUserDeviceStateResult: async () => failure(403),
      },
    });
    expect(refusedCommit).toMatchObject({ status: "unavailable" });
    expect((await laptop.enroll()).status).toBe("enrolled");

    const [link] = user.server.bundles.map((bundle) => bundle.link);
    if (!link) throw new Error("missing link");
    const headless = await enrollUserDevice({
      ...laptop.input,
      api: {
        ...user.server.api,
        getUserDeviceChainResult: async () => ({
          ok: true,
          data: { head: null, links: [link] },
        }),
      },
    });
    expect(headless).toMatchObject({ status: "unavailable" });
  } finally {
    user.close();
  }
});

test("a server that never answers cannot hold a sign-in", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("hung");
    let aborted = false;
    const outcome = await enrollUserDevice({
      ...laptop.input,
      timeoutMs: 20,
      api: {
        ...user.server.api,
        getUserDeviceChainResult: (_userId, _afterVersion, options) =>
          new Promise(() => {
            options?.signal?.addEventListener("abort", () => {
              aborted = true;
            });
          }),
      },
    });
    expect(outcome).toEqual({
      status: "unavailable",
      reason: "enrollment timed out",
    });
    expect(aborted).toBe(true);
    expect(await laptop.stored()).toBeNull();
  } finally {
    user.close();
  }
});

test("work abandoned at the deadline cannot reject unobserved", async () => {
  const user = await createUser();
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  try {
    const laptop = await user.install("abandoned");
    const outcome = await enrollUserDevice({
      ...laptop.input,
      timeoutMs: 10,
      api: {
        ...user.server.api,
        // Fails only after the deadline has passed.
        getUserDeviceChainResult: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          throw new Error("late failure");
        },
      },
    });
    expect(outcome).toMatchObject({ status: "unavailable" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", record);
    user.close();
  }
});

test("transient local SQLite errors defer enrollment without throwing", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("sqlite-transient");
    const transientErrors = [
      new DatabaseUnavailableError("DB has been closed."),
      new Error("Failed query: SELECT enrollment", {
        cause: new Error(DATABASE_TRANSACTION_BUSY_MESSAGE),
      }),
      new LocalSchemaMigrationLockTimeoutError(5_000),
    ];

    for (const transientError of transientErrors) {
      const failingExecSql = createExecSql({
        exec: async () => {
          throw transientError;
        },
      });
      expect(
        await enrollUserDevice({
          ...laptop.input,
          execSql: failingExecSql,
        }),
      ).toEqual({
        status: "unavailable",
        reason: "local database is temporarily unavailable",
      });
    }

    // If the sign-in ended before classification, a transient DB error still
    // resolves as superseded rather than unavailable.
    let current = true;
    const endedExecSql = createExecSql({
      exec: async () => {
        current = false;
        throw new DatabaseUnavailableError("Sign-in generation expired");
      },
    });
    expect(
      await enrollUserDevice({
        ...laptop.input,
        execSql: endedExecSql,
        isCurrent: () => current,
      }),
    ).toEqual({ status: "superseded" });

    // A KeyingVerificationError in a cause chain still throws even when wrapped
    // in a transient-looking local database error.
    const wrappedVerificationError = new Error(
      DATABASE_TRANSACTION_BUSY_MESSAGE,
      {
        cause: new KeyingVerificationError("rollback", "wrapped rollback"),
      },
    );
    await expect(
      enrollUserDevice({
        ...laptop.input,
        execSql: createExecSql({
          exec: async () => {
            throw wrappedVerificationError;
          },
        }),
      }),
    ).rejects.toBe(wrappedVerificationError);

    // Non-transient local errors still throw rather than being masked.
    const unexpectedError = new Error("SQLITE_CORRUPT: malformed database");
    const corruptExecSql = createExecSql({
      exec: async () => {
        throw unexpectedError;
      },
    });
    await expect(
      enrollUserDevice({
        ...laptop.input,
        execSql: corruptExecSql,
      }),
    ).rejects.toBe(unexpectedError);

    // Once the transient lock clears, the next sign-in enrolls normally.
    expect((await laptop.enroll()).status).toBe("enrolled");
  } finally {
    user.close();
  }
});
