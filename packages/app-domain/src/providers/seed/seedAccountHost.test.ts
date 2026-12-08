import { expect, test } from "bun:test";
import type { SeedAccountHost, SeedAccountSession } from "./seedAccountHost";
import { withPooledSeedSessions } from "./seedAccountHost";

interface FakeHost {
  readonly events: string[];
  readonly host: SeedAccountHost;
}

/** A host that records each sign-in and revoke, failing those it is told to. */
function fakeHost(
  options: {
    readonly refuseSignIn?: string;
    /** Refuses only the first sign-in for this key. */
    readonly refuseFirstSignIn?: string;
    readonly failRevoke?: string;
  } = {},
): FakeHost {
  const events: string[] = [];
  let refuseOnce = options.refuseFirstSignIn;
  const host: SeedAccountHost = {
    identityLinkUrl: "https://app.example",
    registerAccount: async (key) => ({
      created: false,
      organizationId: `org-${key}`,
      userId: `user-${key}`,
    }),
    async withSession(key, work) {
      if (key === options.refuseSignIn || key === refuseOnce) {
        refuseOnce = undefined;
        events.push(`refuse ${key}`);
        throw new Error(`refused ${key}`);
      }
      events.push(`sign in ${key}`);
      // Only `userId` is read by the work below.
      const session = { userId: `user-${key}` } as SeedAccountSession;
      let result: Awaited<ReturnType<typeof work>>;
      try {
        result = await work(session);
      } catch (error) {
        events.push(`revoke ${key}`);
        throw error;
      }
      events.push(`revoke ${key}`);
      if (key === options.failRevoke) throw new Error(`revoke failed ${key}`);
      return result;
    },
  };
  return { events, host };
}

test("each key signs in once for all its work and revokes newest first", async () => {
  const { events, host } = fakeHost();
  const users = await withPooledSeedSessions(host, async (pooled) => {
    const seen: string[] = [];
    for (const key of ["rosa", "theo", "rosa", "theo", "rosa"]) {
      seen.push(await pooled.withSession(key, async (s) => s.userId));
    }
    events.push("work done");
    return seen;
  });
  expect(users).toEqual([
    "user-rosa",
    "user-theo",
    "user-rosa",
    "user-theo",
    "user-rosa",
  ]);
  expect(events).toEqual([
    "sign in rosa",
    "sign in theo",
    "work done",
    "revoke theo",
    "revoke rosa",
  ]);
});

test("a failed sign-in reaches the work and every opened session still closes", async () => {
  const { events, host } = fakeHost({ refuseSignIn: "theo" });
  const run = withPooledSeedSessions(host, async (pooled) => {
    await pooled.withSession("rosa", async () => undefined);
    await pooled.withSession("theo", async () => undefined);
  });
  await expect(run).rejects.toThrow("refused theo");
  expect(events).toEqual(["sign in rosa", "refuse theo", "revoke rosa"]);
});

test("a caught sign-in failure is not held: a retry signs in again and the run succeeds", async () => {
  const { events, host } = fakeHost({ refuseFirstSignIn: "rosa" });
  const user = await withPooledSeedSessions(host, async (pooled) => {
    await expect(
      pooled.withSession("rosa", async (s) => s.userId),
    ).rejects.toThrow("refused rosa");
    return pooled.withSession("rosa", async (s) => s.userId);
  });
  expect(user).toBe("user-rosa");
  expect(events).toEqual(["refuse rosa", "sign in rosa", "revoke rosa"]);
});

test("a failed revoke fails the run only when the work succeeded", async () => {
  const succeeded = fakeHost({ failRevoke: "rosa" });
  await expect(
    withPooledSeedSessions(succeeded.host, async (pooled) => {
      await pooled.withSession("rosa", async () => undefined);
      await pooled.withSession("theo", async () => undefined);
    }),
  ).rejects.toThrow("revoke failed rosa");
  // The other session still closed.
  expect(succeeded.events).toContain("revoke theo");

  const failed = fakeHost({ failRevoke: "rosa" });
  await expect(
    withPooledSeedSessions(failed.host, async (pooled) => {
      await pooled.withSession("rosa", async () => undefined);
      throw new Error("work failed");
    }),
  ).rejects.toThrow("work failed");
});

test("the pool refuses sessions once its work has settled", async () => {
  const { events, host } = fakeHost();
  let late: SeedAccountHost | null = null;
  await withPooledSeedSessions(host, async (pooled) => {
    late = pooled;
  });
  const pool = late as SeedAccountHost | null;
  await expect(
    pool?.withSession("rosa", async (s) => s.userId),
  ).rejects.toThrow("The seed's account sessions are closed.");
  expect(events).toEqual([]);
});

test("registration and the link URL pass through to the host", async () => {
  const { events, host } = fakeHost();
  await withPooledSeedSessions(host, async (pooled) => {
    expect(pooled.identityLinkUrl).toBe("https://app.example");
    expect(await pooled.registerAccount("rosa")).toEqual({
      created: false,
      organizationId: "org-rosa",
      userId: "user-rosa",
    });
  });
  // Registration signs nothing in through the pool.
  expect(events).toEqual([]);
});
