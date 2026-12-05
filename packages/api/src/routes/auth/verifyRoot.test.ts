import { beforeAll, expect, test } from "bun:test";
import { authChallengeSigningBytes, sign } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import { requestChallenge, submitVerify } from "../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  grantTestRootAccess,
  revokeTestRootAccess,
} from "../../../test/helpers/rootOperator";

const user = createTestUser();

async function verifyAndReadIsRoot(): Promise<boolean> {
  const challengeRes = await requestChallenge(user.fingerprint);
  const { challenge } = await challengeRes.json();
  invariant(typeof challenge === "string", "expected challenge string");
  const signature = sign(
    authChallengeSigningBytes({
      apiOrigin: "http://localhost",
      challengeHex: challenge,
      fingerprint: user.fingerprint,
    }),
    user.signing.signingPrivateKey,
  );
  const res = await submitVerify(user.fingerprint, signature);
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
