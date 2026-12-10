import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import {
  generateUserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { UserDeviceChainFixture } from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { VERIFY_ERROR_CODES } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
} from "../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  authenticatorCode,
  enableTwoFactorForTest,
  verifyWithSecondFactor,
} from "../../../test/helpers/twoFactor";

async function signedInUser(): Promise<TestUser> {
  const user = createTestUser();
  await registerAndAuthenticate(user);
  return user;
}

/** The head the chain route serves, which a sign-in's response must match. */
async function servedChain(user: TestUser) {
  const served = (await (
    await fetchUserDeviceChain(user.userId, user.token)
  ).json()) as {
    head: { stateHash: string; userId: string; version: number } | null;
    links: UserDeviceStateLink[];
  };
  return served;
}

test("a sign-in reports the head of the user's device chain", async () => {
  const user = await signedInUser();
  const genesis = await servedChain(user);
  expect(genesis.head).toMatchObject({ userId: user.userId, version: 1 });

  const first = await verifyWithSecondFactor(user);
  expect(first.status).toBe(200);
  expect((await first.json()).userDeviceHead).toEqual(genesis.head);

  // The head a later sign-in reports follows the chain.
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
    links: genesis.links,
  });
  if (!verified.ok) throw verified.error;
  chain.progress = verified.value;
  chain.secrets[0] = user.userKeyEpochSecret;
  const paired = await chain.apply({ add: [generateUserDeviceKeys()] });
  expect((await commitUserDeviceState(paired.bundle, user.token)).status).toBe(
    200,
  );
  const second = await verifyWithSecondFactor(user);
  const moved = (await second.json()).userDeviceHead;
  expect(moved).toEqual((await servedChain(user)).head);
  expect(moved).toMatchObject({ version: 2 });
  expect(moved.stateHash).not.toBe(genesis.head?.stateHash);
});

test("only the response that issues the session reports the head", async () => {
  const user = await signedInUser();
  const { secret } = await enableTwoFactorForTest(user);

  const missing = await verifyWithSecondFactor(user);
  expect(missing.status).toBe(401);
  const refused = await missing.json();
  expect(refused).toMatchObject({
    authenticated: false,
    code: VERIFY_ERROR_CODES.twoFactorRequired,
  });
  expect(refused).not.toHaveProperty("userDeviceHead");

  const answered = await verifyWithSecondFactor(user, {
    twoFactor: {
      code: authenticatorCode(secret, 1),
      method: "totp",
      rememberDevice: false,
    },
  });
  expect(answered.status).toBe(200);
  expect((await answered.json()).userDeviceHead).toMatchObject({
    userId: user.userId,
    version: 1,
  });
});

test("a user with no device chain is reported no head", async () => {
  const user = await signedInUser();
  await db.delete(userDevices).where(eq(userDevices.userId, user.userId));
  await db
    .delete(userDeviceStates)
    .where(eq(userDeviceStates.userId, user.userId));

  const response = await verifyWithSecondFactor(user);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.authenticated).toBe(true);
  expect(body).not.toHaveProperty("userDeviceHead");
});
