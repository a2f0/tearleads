import { expect, test } from "bun:test";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  TWO_FACTOR_ERROR_CODES,
  VERIFY_ERROR_CODES,
} from "@tearleads/validators/response";
import invariant from "invariant";
import {
  authenticatorCode,
  enableTwoFactorForTest,
  signedTwoFactorEnableSignature,
  signedTwoFactorSetupBody,
  twoFactorRequest,
  verifyWithSecondFactor,
} from "../../../test/helpers/auth/twoFactor";
import { authenticate } from "../../../test/helpers/authenticate";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";

async function signedInUser(): Promise<TestUser> {
  const user = createTestUser();
  await registerAndAuthenticate(user);
  return user;
}

async function signedInToken(
  user: TestUser,
  secondFactor: Parameters<typeof verifyWithSecondFactor>[1],
): Promise<{ deviceToken?: string; token: string }> {
  const response = await verifyWithSecondFactor(user, secondFactor);
  expect(response.status).toBe(200);
  const body = await response.json();
  invariant(typeof body.token === "string", "expected session token");
  return { deviceToken: body.twoFactorDeviceToken, token: body.token };
}

function totp(code: string, rememberDevice = false) {
  return { twoFactor: { code, method: "totp" as const, rememberDevice } };
}

test("turning two-factor on verifies this session and revokes the others", async () => {
  const user = await signedInUser();
  const first = user.token;
  await authenticate(user);
  const second = user.token;

  const initial = await twoFactorRequest(first, "");
  expect(await initial.json()).toEqual({
    enabled: false,
    recoveryCodesRemaining: 0,
    requiredByOrganizationIds: [],
    sessionVerified: false,
  });

  const setup = await twoFactorRequest(
    first,
    "/setup",
    await signedTwoFactorSetupBody(user),
  );
  expect(setup.status).toBe(200);
  const { otpauthUri, secret, setupChallenge } = await setup.json();
  expect(otpauthUri).toStartWith("otpauth://totp/Tearleads:");
  expect(secret).toMatch(/^[A-Z2-7]{32}$/);
  expect(setupChallenge).toMatch(/^[0-9a-f]{64}$/);

  const rootSignature = signedTwoFactorEnableSignature(user, setupChallenge);
  const wrong = await twoFactorRequest(first, "/enable", {
    code: "000000" === authenticatorCode(secret) ? "111111" : "000000",
    rememberDevice: false,
    rootSignature,
    setupChallenge,
  });
  expect(wrong.status).toBe(400);
  expect(await wrong.json()).toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.invalidCode,
  });

  const enable = await twoFactorRequest(first, "/enable", {
    code: authenticatorCode(secret),
    rememberDevice: false,
    rootSignature,
    setupChallenge,
  });
  expect(enable.status).toBe(200);
  const enabled = await enable.json();
  expect(enabled.enabled).toBe(true);
  expect(enabled.recoveryCodes).toHaveLength(10);
  expect(enabled.deviceToken).toBeUndefined();

  expect((await twoFactorRequest(second, "")).status).toBe(401);
  expect(await (await twoFactorRequest(first, "")).json()).toEqual({
    enabled: true,
    recoveryCodesRemaining: 10,
    requiredByOrganizationIds: [],
    sessionVerified: true,
  });
  const again = await twoFactorRequest(
    first,
    "/setup",
    await signedTwoFactorSetupBody(user),
  );
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.alreadyEnabled,
  });
});

test("sign-in asks for a code, refuses a replayed one, and remembers a device", async () => {
  const user = await signedInUser();
  const { enablingCode, secret } = await enableTwoFactorForTest(user);

  const missing = await verifyWithSecondFactor(user);
  expect(missing.status).toBe(401);
  expect(await missing.json()).toMatchObject({
    authenticated: false,
    code: VERIFY_ERROR_CODES.twoFactorRequired,
  });

  // The enabling code's step is spent.
  const replayed = await verifyWithSecondFactor(user, totp(enablingCode));
  expect(replayed.status).toBe(401);
  expect(await replayed.json()).toMatchObject({
    code: VERIFY_ERROR_CODES.twoFactorInvalid,
  });

  const remembered = await signedInToken(
    user,
    totp(authenticatorCode(secret, 1), true),
  );
  expect(remembered.deviceToken).toMatch(/^[0-9a-f]{64}$/);
  expect(
    await (await twoFactorRequest(remembered.token, "")).json(),
  ).toMatchObject({ sessionVerified: true });

  invariant(remembered.deviceToken, "expected a device token");
  const trusted = await signedInToken(user, {
    twoFactorDeviceToken: remembered.deviceToken,
  });
  expect(trusted.deviceToken).toBeUndefined();

  const forged = await verifyWithSecondFactor(user, {
    twoFactorDeviceToken: "a".repeat(64),
  });
  expect(forged.status).toBe(401);
});

test("each recovery code signs in once", async () => {
  const user = await signedInUser();
  const { recoveryCodes } = await enableTwoFactorForTest(user);
  const [code] = recoveryCodes;
  invariant(code, "expected a recovery code");
  const answer = {
    twoFactor: {
      code: code.toUpperCase(),
      method: "recovery_code" as const,
      rememberDevice: false,
    },
  };

  const { token } = await signedInToken(user, answer);
  const reused = await verifyWithSecondFactor(user, answer);
  expect(reused.status).toBe(401);
  expect(await (await twoFactorRequest(token, "")).json()).toMatchObject({
    recoveryCodesRemaining: 9,
  });
});

test("five wrong codes lock code entry, even for a correct code", async () => {
  const user = await signedInUser();
  const { secret } = await enableTwoFactorForTest(user);
  const wrong = authenticatorCode(secret, 1) === "000000" ? "111111" : "000000";

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const response = await verifyWithSecondFactor(user, totp(wrong));
    expect(response.status).toBe(401);
  }
  const fifth = await verifyWithSecondFactor(user, totp(wrong));
  expect(fifth.status).toBe(429);
  expect(await fifth.json()).toMatchObject({
    code: VERIFY_ERROR_CODES.twoFactorLocked,
  });

  const correct = await verifyWithSecondFactor(
    user,
    totp(authenticatorCode(secret, 1)),
  );
  expect(correct.status).toBe(429);
});

test("new recovery codes replace the old ones", async () => {
  const user = await signedInUser();
  const { recoveryCodes, secret } = await enableTwoFactorForTest(user);

  const response = await twoFactorRequest(user.token, "/recovery-codes", {
    code: authenticatorCode(secret, 1),
    method: "totp",
  });
  expect(response.status).toBe(200);
  const { recoveryCodes: replacement } = await response.json();
  expect(replacement).toHaveLength(10);

  const [old] = recoveryCodes;
  invariant(old, "expected a recovery code");
  const stale = await verifyWithSecondFactor(user, {
    twoFactor: { code: old, method: "recovery_code", rememberDevice: false },
  });
  expect(stale.status).toBe(401);
});

test("turning two-factor off revokes every session and forgets devices", async () => {
  const user = await signedInUser();
  const { deviceToken, secret } = await enableTwoFactorForTest(user, true);
  invariant(deviceToken, "expected a device token");

  const disabled = await twoFactorRequest(user.token, "/disable", {
    code: authenticatorCode(secret, 1),
    method: "totp",
  });
  expect(disabled.status).toBe(200);
  expect(await disabled.json()).toEqual({
    enabled: false,
    recoveryCodesRemaining: 0,
    requiredByOrganizationIds: [],
    sessionVerified: false,
  });
  expect((await twoFactorRequest(user.token, "")).status).toBe(401);

  const { token } = await signedInToken(user, {});
  const { secret: next } = await enableTwoFactorForTest(user, false, token);
  // The device was remembered for the earlier enrollment only.
  const stale = await verifyWithSecondFactor(user, {
    twoFactorDeviceToken: deviceToken,
  });
  expect(stale.status).toBe(401);
  expect(next).not.toBe(secret);
});

test("disabling and new codes need two-factor to be on", async () => {
  const user = await signedInUser();
  for (const path of ["/disable", "/recovery-codes"]) {
    const response = await twoFactorRequest(user.token, path, {
      code: "000000",
      method: "totp",
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: TWO_FACTOR_ERROR_CODES.notEnabled,
    });
  }
});

test("singleUseDeviceToken with rememberDevice=false works once and is rejected on replay", async () => {
  const user = await signedInUser();
  const { secret } = await enableTwoFactorForTest(user, false);

  const first = await verifyWithSecondFactor(user, {
    twoFactor: {
      code: authenticatorCode(secret, 1),
      method: "totp",
      rememberDevice: false,
      singleUseDeviceToken: true,
    },
  });
  expect(first.status).toBe(200);
  const firstBody = (await first.json()) as { twoFactorDeviceToken?: string };
  invariant(firstBody.twoFactorDeviceToken, "expected single-use token");

  // A mismatched user attempting to use this token must be rejected WITHOUT
  // consuming the token for its owner.
  const otherUser = await signedInUser();
  const { secret: otherSecret } = await enableTwoFactorForTest(
    otherUser,
    false,
  );
  const wrongUser = await verifyWithSecondFactor(otherUser, {
    twoFactorDeviceToken: firstBody.twoFactorDeviceToken,
  });
  expect(wrongUser.status).toBe(401);

  // Concurrent redemptions by the owner using distinct active sign-in keys
  // (root + genesis device, avoiding single-fingerprint challenge overwrite)
  // allow at most one winner on the single-use token's atomic consumption.
  const deviceSigner = {
    fingerprint: await toFingerprint(
      user.device.signingKeyPair.signingPublicKey,
    ),
    signingPrivateKey: user.device.signingKeyPair.signingPrivateKey,
  };
  const [attemptA, attemptB] = await Promise.all([
    verifyWithSecondFactor(user, {
      twoFactorDeviceToken: firstBody.twoFactorDeviceToken,
    }),
    verifyWithSecondFactor(user, {
      signer: deviceSigner,
      twoFactorDeviceToken: firstBody.twoFactorDeviceToken,
    }),
  ]);
  const statuses = [attemptA.status, attemptB.status].sort((a, b) => a - b);
  expect(statuses).toEqual([200, 401]);
  const loser = attemptA.status === 401 ? attemptA : attemptB;
  expect(await loser.json()).toMatchObject({
    code: VERIFY_ERROR_CODES.twoFactorRequired,
  });

  // Subsequent replay is rejected because the token was consumed.
  const replay = await verifyWithSecondFactor(user, {
    twoFactorDeviceToken: firstBody.twoFactorDeviceToken,
  });
  expect(replay.status).toBe(401);

  // When rememberDevice=true, singleUseDeviceToken is ignored and the token stays reusable.
  const remembered = await verifyWithSecondFactor(otherUser, {
    twoFactor: {
      code: authenticatorCode(otherSecret, 1),
      method: "totp",
      rememberDevice: true,
      singleUseDeviceToken: true,
    },
  });
  expect(remembered.status).toBe(200);
  const rememberedBody = (await remembered.json()) as {
    twoFactorDeviceToken?: string;
  };
  invariant(rememberedBody.twoFactorDeviceToken, "expected remembered token");
  expect(
    (
      await verifyWithSecondFactor(otherUser, {
        twoFactorDeviceToken: rememberedBody.twoFactorDeviceToken,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await verifyWithSecondFactor(otherUser, {
        twoFactorDeviceToken: rememberedBody.twoFactorDeviceToken,
      })
    ).status,
  ).toBe(200);
});
