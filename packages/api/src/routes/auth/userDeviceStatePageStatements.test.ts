import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { userDeviceStates } from "@tearleads/api-shared/schema";
import {
  generateUserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { UserDeviceChainFixture } from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import { commitUserDeviceState } from "../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { loadUserDeviceChainPage } from "../../workflows/auth/userDevices/store";

async function statementsOf<T>(work: () => Promise<T>) {
  const counter = { statements: 0 };
  const value = await withDatabaseStatementCounter(counter, work);
  return { statements: counter.statements, value };
}

test("a chain page reads its head with its links", async () => {
  const user = createTestUser();
  await registerAndAuthenticate(user);
  const page = (afterVersion: number, limit = 64) =>
    statementsOf(() =>
      loadUserDeviceChainPage(db, { afterVersion, limit, userId: user.userId }),
    );
  const genesis = await page(0);
  const chain = new UserDeviceChainFixture({
    identity: {
      userId: user.userId,
      rootSigningPublicKey: user.signing.signingPublicKey,
      rootRecoveryPublicKey: user.kem.publicKey,
    },
    rootRecoveryKeyPair: user.kem,
    rootSigningKeyPair: user.signing,
  });
  const verified = await verifyUserDeviceChain({
    identity: chain.identity,
    links: genesis.value.links,
  });
  if (!verified.ok) throw verified.error;
  chain.progress = verified.value;
  chain.secrets[0] = user.userKeyEpochSecret;
  for (let added = 0; added < 2; added += 1) {
    const next = await chain.apply({ add: [generateUserDeviceKeys()] });
    expect((await commitUserDeviceState(next.bundle, user.token)).status).toBe(
      200,
    );
  }
  const head = {
    stateHash: chain.verified.stateHashes[2] ?? "",
    userId: user.userId,
    version: 3,
  };

  // Links: the head joined to the page, then the devices the page adds.
  const whole = await page(0);
  expect(whole.statements).toBe(2);
  expect(whole.value.head).toEqual(head);
  expect(
    await verifyUserDeviceChain({
      identity: chain.identity,
      links: whole.value.links,
    }),
  ).toEqual({ ok: true, value: chain.verified });

  // A page that stops short of the head still names the head.
  const first = await page(0, 2);
  expect(first.statements).toBe(2);
  expect(first.value.head).toEqual(head);
  expect(first.value.links.map((link) => link.state.version)).toEqual([1, 2]);
  const rest = await page(2, 2);
  expect(rest.value.links.map((link) => link.state.version)).toEqual([3]);
  expect(rest.value.links[0]?.addedDeviceKeys).toHaveLength(1);
  const links: UserDeviceStateLink[] = [
    ...first.value.links,
    ...rest.value.links,
  ];
  expect(
    await verifyUserDeviceChain({ identity: chain.identity, links }),
  ).toEqual({ ok: true, value: chain.verified });

  // Nothing past the reader: the head alone, in one statement.
  for (const afterVersion of [3, 9]) {
    const unchanged = await page(afterVersion);
    expect(unchanged.statements).toBe(1);
    expect(unchanged.value).toEqual({ head, links: [] });
  }

  // No chain: no head and no links, in one statement.
  const stranger = await statementsOf(() =>
    loadUserDeviceChainPage(db, {
      afterVersion: 0,
      limit: 64,
      userId: crypto.randomUUID(),
    }),
  );
  expect(stranger).toEqual({ statements: 1, value: { head: null, links: [] } });

  // The head is the newest stored state, whatever the page holds.
  const [stored] = await db
    .select({ stateHash: userDeviceStates.stateHash })
    .from(userDeviceStates)
    .where(
      and(
        eq(userDeviceStates.userId, user.userId),
        eq(userDeviceStates.version, 3),
      ),
    );
  expect(stored?.stateHash).toBe(head.stateHash);
});
