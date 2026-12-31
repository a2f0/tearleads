import { beforeAll, expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import {
  grantTestRootAccess,
  revokeTestRootAccess,
} from "../../../test/helpers/auth/rootOperator";
import { requestAndVerifyChallenge } from "../../../test/helpers/auth/sessionAuthFixtures";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";

const user = createTestUser();

async function verifyAndReadIsRoot(): Promise<boolean> {
  const res = await requestAndVerifyChallenge({
    fingerprint: user.fingerprint,
    signingPrivateKey: user.signing.signingPrivateKey,
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.authenticated).toBe(true);
  expect(typeof body.isRoot).toBe("boolean");
  return body.isRoot;
}

beforeAll(async () => {
  await registerAndAuthenticate(user);
});

test("verify reports an ordinary identity as not root", async () => {
  await expect(verifyAndReadIsRoot()).resolves.toBe(false);
});

test("verify reports an administrator of the operator organization as root", async () => {
  await grantTestRootAccess(user);
  await expect(verifyAndReadIsRoot()).resolves.toBe(true);
});

test("verify reports an identity removed from its Admins as not root again", async () => {
  await revokeTestRootAccess(user);
  await expect(verifyAndReadIsRoot()).resolves.toBe(false);
});
