import { afterEach, expect, test } from "bun:test";
import {
  createSeedAbortError,
  throwIfSeedAborted,
} from "@tearleads/app-domain/providers/seed/seedSession";
import { createIdentitySeedPhrase } from "@tearleads/crypto";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import { createTestSeedAccounts } from "../../../test/helpers/seedAccountClients";

afterEach(resetMockServer, MOCK_SERVER_RESET_TIMEOUT_MS);

function logoutsSince(start: number): number {
  return listProxiedApiRequests()
    .slice(start)
    .filter(
      ({ method, url }) =>
        method === "POST" && new URL(url).pathname === "/auth/logout",
    ).length;
}

test("a browser seed account registers once, then each session signs in and is revoked", async () => {
  useTestApiAppHandlers();
  const { accounts, opened } = createTestSeedAccounts(
    new AbortController().signal,
  );
  const key = createIdentitySeedPhrase();

  const created = await accounts.registerAccount(key);
  expect(created.created).toBe(true);
  expect(await accounts.registerAccount(key)).toEqual({
    ...created,
    created: false,
  });

  const before = listProxiedApiRequests().length;
  const userId = await accounts.withSession(key, async (session) => {
    expect(session.sdk.session.isAuthenticated).toBe(true);
    return session.userId;
  });
  expect(userId).toBe(created.userId);
  expect(logoutsSince(before)).toBe(1);

  // A failed piece of work still revokes its session.
  const failing = listProxiedApiRequests().length;
  await expect(
    accounts.withSession(key, async () => {
      throw new Error("work failed");
    }),
  ).rejects.toThrow("work failed");
  expect(logoutsSince(failing)).toBe(1);
  // Every session, and the registration, opened a database of its own.
  expect(new Set(opened).size).toBe(opened.length);
}, 60_000);

test("cancelling during a seed account session still revokes it", async () => {
  useTestApiAppHandlers();
  const controller = new AbortController();
  const { accounts } = createTestSeedAccounts(controller.signal);
  const key = createIdentitySeedPhrase();
  await accounts.registerAccount(key);

  const before = listProxiedApiRequests().length;
  await expect(
    accounts.withSession(key, async () => {
      controller.abort(createSeedAbortError());
      throwIfSeedAborted(controller.signal);
    }),
  ).rejects.toThrow(createSeedAbortError().message);
  expect(logoutsSince(before)).toBe(1);
}, 60_000);

test("a cancelled run opens no seed account session", async () => {
  useTestApiAppHandlers();
  const controller = new AbortController();
  controller.abort();
  const { accounts, opened } = createTestSeedAccounts(controller.signal);
  await expect(
    accounts.withSession(createIdentitySeedPhrase(), async () => undefined),
  ).rejects.toThrow();
  expect(opened).toEqual([]);
});
