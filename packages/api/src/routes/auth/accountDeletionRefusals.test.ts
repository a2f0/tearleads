import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizations,
  userDeviceStates,
  users,
} from "@tearleads/api-shared/schema";
import {
  authChallengeSigningBytes,
  generateUserDeviceKeys,
  sign,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { createOrganizationRequestBody } from "../../../test/helpers/api/submitCreateOrganization";
import {
  createSharedOrganizationForAccountDeletion,
  createStripeSubscriptionCancelApp,
  expectDeleteAccountCancelsStripe,
  expectNativeSubscriptionAckForDeletion,
  expectStripeOutageFailsClosed,
  readUserDeletedAt,
  seedActiveNativeBilling,
  seedStripePersonalBilling,
  setupSharedOrganizationWithMember,
  submitDeleteAccount,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { grantTestRootAccess } from "../../../test/helpers/auth/rootOperator";
import {
  authenticatorCode,
  enableTwoFactorForTest,
} from "../../../test/helpers/auth/twoFactor";
import { authorDeviceChange } from "../../../test/helpers/auth/userDeviceChain";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { isLiveUserSession, listUserSessions } from "../../middleware/session";
import { deleteAccount } from "../../services/auth/accountDeletion";
import { createChallenge } from "../../services/auth/createChallenge";
import {
  VerifyChallengeError,
  verifyChallenge,
} from "../../services/auth/verifyChallenge";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import {
  runCommitUserDeviceStateWorkflow,
  UserDeviceStateRequestError,
} from "../../workflows/auth/userDevices/commit";
import { runCreateOrganizationWorkflow } from "../../workflows/organizations/provision/createOrganization";
import { OrganizationProvisioningError } from "../../workflows/organizations/provision/provisionOrganizationError";

test("refuses root operator deletion with 409 account_delete_root_forbidden", async () => {
  const rootUser = createTestUser();
  await registerAndAuthenticateWithOrganization(rootUser);
  await grantTestRootAccess(rootUser);

  const response = await submitDeleteAccount(rootUser.token);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.rootForbidden,
  });
  expect(await readUserDeletedAt(rootUser.userId)).toBeNull();
});

test("refuses sole admin of shared organization with other members or active billing", async () => {
  const { admin, sharedOrgId: sharedOrgWithMember } =
    await setupSharedOrganizationWithMember({ localBilling: true });

  const sharedOrgWithBilling =
    await createSharedOrganizationForAccountDeletion(admin);
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, sharedOrgWithBilling));

  const response = await submitDeleteAccount(admin.token);
  expect(response.status).toBe(409);
  const body = (await response.json()) as {
    code: string;
    organizationIds: string[];
  };
  expect(body.code).toBe(
    ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization,
  );
  expect(body.organizationIds).toEqual(
    [sharedOrgWithMember, sharedOrgWithBilling].sort(),
  );
  expect(await readUserDeletedAt(admin.userId)).toBeNull();
});

test("enforces 2FA without remembered-device bypass, locks on repeated misses, and accepts TOTP or recovery code", async () => {
  const totpUser = createTestUser();
  await registerAndAuthenticateWithOrganization(totpUser);
  const { secret } = await enableTwoFactorForTest(totpUser, true);

  // Missing 2FA -> 401 two_factor_required.
  const missing = await submitDeleteAccount(totpUser.token, {});
  expect(missing.status).toBe(401);
  expect(await missing.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.twoFactorRequired,
  });
  expect(await readUserDeletedAt(totpUser.userId)).toBeNull();

  // Wrong code -> 401 two_factor_invalid (and locks on 5th attempt).
  const validCode = authenticatorCode(secret, 1);
  const wrongCode = validCode === "000000" ? "111111" : "000000";
  for (let i = 0; i < 4; i += 1) {
    const wrong = await submitDeleteAccount(totpUser.token, {
      twoFactor: { code: wrongCode, method: "totp", rememberDevice: false },
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({
      code: ACCOUNT_DELETE_ERROR_CODES.twoFactorInvalid,
    });
  }
  const locked = await submitDeleteAccount(totpUser.token, {
    twoFactor: { code: wrongCode, method: "totp", rememberDevice: false },
  });
  expect(locked.status).toBe(429);
  expect(await locked.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.twoFactorLocked,
  });
  expect(await readUserDeletedAt(totpUser.userId)).toBeNull();

  // Separate user succeeds with a valid TOTP code.
  const okTotpUser = createTestUser();
  await registerAndAuthenticateWithOrganization(okTotpUser);
  const okSetup = await enableTwoFactorForTest(okTotpUser);
  const okRes = await submitDeleteAccount(okTotpUser.token, {
    twoFactor: {
      code: authenticatorCode(okSetup.secret, 1),
      method: "totp",
      rememberDevice: false,
    },
  });
  expect(okRes.status).toBe(200);
  expect(await readUserDeletedAt(okTotpUser.userId)).not.toBeNull();

  // Separate user succeeds with a recovery code.
  const recoveryUser = createTestUser();
  await registerAndAuthenticateWithOrganization(recoveryUser);
  const recoverySetup = await enableTwoFactorForTest(recoveryUser);
  const [recoveryCode] = recoverySetup.recoveryCodes;
  invariant(recoveryCode, "expected recovery code");
  const recRes = await submitDeleteAccount(recoveryUser.token, {
    twoFactor: {
      code: recoveryCode,
      method: "recovery_code",
      rememberDevice: false,
    },
  });
  expect(recRes.status).toBe(200);
  expect(await readUserDeletedAt(recoveryUser.userId)).not.toBeNull();
});

test("cancels Stripe subscription before tombstoning and fails closed with 502 if Stripe fails", async () => {
  const user = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(user);
  const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const { customerId, subscriptionId: subId } = await seedStripePersonalBilling(
    {
      currentPeriodEndsAt: futureEnd,
      organizationId: personalOrgId,
      userId: user.userId,
    },
  );

  // Stripe 500 -> fails closed with 502 and leaves account completely intact.
  await expectStripeOutageFailsClosed({
    token: user.token,
    userId: user.userId,
  });

  // Stripe succeeds -> cancels subscription directly BEFORE tombstoning and deletes account.
  const cancelledSubIds: string[] = [];
  let deletedAtDuringCancel: Date | null | undefined;
  const succeedingApp = createStripeSubscriptionCancelApp({
    allowDirectLookup: true,
    cancelAtSeconds: Math.floor(futureEnd.getTime() / 1000),
    customerId,
    listIncludesSubscription: true,
    onCancel: async (url) => {
      deletedAtDuringCancel = await readUserDeletedAt(user.userId);
      cancelledSubIds.push(url);
    },
    organizationId: personalOrgId,
    subscriptionId: subId,
    userId: user.userId,
  });
  await expectDeleteAccountCancelsStripe(user, succeedingApp);
  expect(deletedAtDuringCancel).toBeNull();
  expect(cancelledSubIds).toHaveLength(1);
  expect(await readUserDeletedAt(user.userId)).not.toBeNull();
});

test("requires acknowledgement for active native store subscription without hard-blocking", async () => {
  const user = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(user);
  const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await seedActiveNativeBilling({
    currentPeriodEndsAt: futureEnd,
    organizationId: personalOrgId,
    userId: user.userId,
  });

  expect(await expectNativeSubscriptionAckForDeletion(user)).toMatchObject({
    deleted: true,
    personalOrganizationPurged: true,
    stripeSubscriptionCancelled: false,
  });
});

test("surviving websocket liveness check and raced login both refuse a deleted account", async () => {
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);
  const [live] = await listUserSessions({
    currentToken: "",
    userId: user.userId,
  });
  invariant(live, "expected live session");
  expect(
    await isLiveUserSession({ sessionId: live.id, userId: user.userId }),
  ).toBe(true);

  // Delete account while session destruction fails, leaving the KV session behind.
  await deleteAccount(
    getDefaultApiServiceRuntime(),
    {
      destroyUserSession: async () => {
        throw new Error("kv unavailable");
      },
      listUserSessions,
    },
    { sourceIpAddress: null, userId: user.userId },
    {},
  );
  // Websocket liveness check must still reject the deleted user.
  expect(
    await isLiveUserSession({ sessionId: live.id, userId: user.userId }),
  ).toBe(false);

  // Raced login: deletion lands during createSession -> session is revoked and throws account_deleted.
  const racedUser = createTestUser();
  await registerAndAuthenticateWithOrganization(racedUser);
  const runtime = createServiceTestRuntime();
  const fingerprint = await toFingerprint(racedUser.signing.signingPublicKey);
  const { challenge } = await createChallenge(runtime, { fingerprint });
  const signature = bytesToBase64(
    sign(
      authChallengeSigningBytes({
        apiOrigin: "https://api.example.test",
        challengeHex: challenge,
        fingerprint,
      }),
      racedUser.signing.signingPrivateKey,
    ),
  );
  const revoked: string[] = [];
  runtime.sessionTokenIssuer.createSession = async () => {
    await db
      .update(users)
      .set({ deletedAt: new Date() })
      .where(eq(users.id, racedUser.userId));
    return { sessionId: "raced-delete-session", token: "raced-token" };
  };
  runtime.sessionTokenIssuer.revokeSession = async ({ sessionId }) => {
    revoked.push(sessionId);
    return true;
  };

  let caught: unknown;
  try {
    await verifyChallenge(runtime, {
      apiOrigin: "https://api.example.test",
      fingerprint,
      signature,
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(VerifyChallengeError);
  expect((caught as VerifyChallengeError).reason).toBe("account_deleted");
  expect(revoked).toEqual(["raced-delete-session"]);
});

test("refuses in-flight device-chain commit and organization provisioning for a deleted user", async () => {
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);

  // Author valid device-chain and org-creation payloads BEFORE deletion to
  // simulate requests that passed auth just before account deletion committed.
  const secondaryDevice = generateUserDeviceKeys();
  const authoredDevice = await authorDeviceChange(user, {
    add: secondaryDevice,
    signedAt: "2026-05-10T00:00:00.000Z",
  });
  const orgId = crypto.randomUUID();
  const createOrgBody = await createOrganizationRequestBody(user, {
    organizationId: orgId,
  });

  const deleteRes = await submitDeleteAccount(user.token, {});
  expect(deleteRes.status).toBe(200);

  let deviceErr: unknown;
  try {
    await runCommitUserDeviceStateWorkflow(
      db,
      user.userId,
      authoredDevice.bundle,
    );
  } catch (error) {
    deviceErr = error;
  }
  expect(deviceErr).toBeInstanceOf(UserDeviceStateRequestError);
  expect((deviceErr as UserDeviceStateRequestError).status).toBe(403);
  expect((deviceErr as UserDeviceStateRequestError).code).toBe(
    "user_device_state_unauthorized",
  );
  const states = await db
    .select()
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, user.userId));
  for (const state of states) {
    expect(state.keyEnvelopes).toBeNull();
    expect(state.sealedUserKeyring).toBeNull();
  }

  let orgErr: unknown;
  try {
    await runCreateOrganizationWorkflow(db, createOrgBody, "http://localhost");
  } catch (error) {
    orgErr = error;
  }
  expect(orgErr).toBeInstanceOf(OrganizationProvisioningError);
  expect((orgErr as OrganizationProvisioningError).status).toBe(403);
  expect(
    await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, orgId)),
  ).toHaveLength(0);
});
