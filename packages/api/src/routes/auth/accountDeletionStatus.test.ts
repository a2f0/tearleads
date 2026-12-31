import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling, users } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  createSharedOrganizationForAccountDeletion,
  fetchDeletionStatus,
  seedStripePersonalBilling,
  submitDeleteAccount,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { grantTestRootAccess } from "../../../test/helpers/auth/rootOperator";
import { enableTwoFactorForTest } from "../../../test/helpers/auth/twoFactor";
import { addMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";

test("preflight status reflects normal, 2FA, root, shared-org, Stripe, and native states", async () => {
  const normal = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(normal);
  expect(await fetchDeletionStatus(normal.token)).toEqual({
    blockingSharedOrganizations: [],
    canDelete: true,
    defaultOrganizationId: personalOrgId,
    isRootOperator: false,
    leavingSharedOrganizationIds: [],
    personalBilling: {
      canCancelDirectly: false,
      currentPeriodEndsAt: null,
      hasActiveNativeSubscription: false,
      status: "trialing",
      subscriptionSource: null,
    },
    requiresTwoFactor: false,
  });

  // Enable 2FA on normal user.
  await enableTwoFactorForTest(normal);
  expect((await fetchDeletionStatus(normal.token)).requiresTwoFactor).toBe(
    true,
  );

  // Stripe personal billing reports canCancelDirectly=true.
  const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await seedStripePersonalBilling({
    currentPeriodEndsAt: futureEnd,
    organizationId: personalOrgId,
    userId: normal.userId,
  });
  expect((await fetchDeletionStatus(normal.token)).personalBilling).toEqual({
    canCancelDirectly: true,
    currentPeriodEndsAt: futureEnd.toISOString(),
    hasActiveNativeSubscription: false,
    status: "active",
    subscriptionSource: "stripe",
  });

  // Active native subscription on a different user reports hasActiveNativeSubscription=true.
  const nativeUser = createTestUser();
  const nativeOrgId = await registerAndAuthenticateWithOrganization(nativeUser);
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: futureEnd,
      provider: "revenuecat",
      providerCustomerId: nativeUser.userId,
      providerProductId: "tearleads_sync_monthly",
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, nativeOrgId));
  expect((await fetchDeletionStatus(nativeUser.token)).personalBilling).toEqual(
    {
      canCancelDirectly: false,
      currentPeriodEndsAt: futureEnd.toISOString(),
      hasActiveNativeSubscription: true,
      status: "active",
      subscriptionSource: "native",
    },
  );

  // Root operator reports isRootOperator=true and canDelete=false.
  const rootUser = createTestUser();
  await registerAndAuthenticateWithOrganization(rootUser);
  await grantTestRootAccess(rootUser);
  const rootStatus = await fetchDeletionStatus(rootUser.token);
  expect(rootStatus.isRootOperator).toBe(true);
  expect(rootStatus.canDelete).toBe(false);

  // Sole admin vs non-blocking member of a shared organization.
  const admin = createTestUser();
  await registerAndAuthenticateWithOrganization(admin);
  const member = createTestUser();
  await registerAndAuthenticateWithOrganization(member);
  const sharedOrgId = await createSharedOrganizationForAccountDeletion(admin, {
    activateBilling: true,
  });
  await addMemberGroupUser({
    actor: admin,
    memberUserId: member.userId,
    organizationId: sharedOrgId,
  });
  // Switch back to local billing so blocking is solely due to other active members.
  await db
    .update(organizationBilling)
    .set({ status: "local", trialEndsAt: null })
    .where(eq(organizationBilling.organizationId, sharedOrgId));

  const adminStatus = await fetchDeletionStatus(admin.token);
  expect(adminStatus.canDelete).toBe(false);
  expect(adminStatus.blockingSharedOrganizations).toEqual([
    {
      hasActiveBilling: false,
      memberCount: 2,
      organizationId: sharedOrgId,
    },
  ]);

  const memberStatus = await fetchDeletionStatus(member.token);
  expect(memberStatus.canDelete).toBe(true);
  expect(memberStatus.blockingSharedOrganizations).toEqual([]);
  expect(memberStatus.leavingSharedOrganizationIds).toEqual([sharedOrgId]);
});

test("blocks deletion when personal organization has another active member", async () => {
  const owner = createTestUser();
  const personalOrgId = await registerAndAuthenticateWithOrganization(owner);
  const guest = createTestUser();
  await registerAndAuthenticateWithOrganization(guest);

  await addMemberGroupUser({
    actor: owner,
    memberUserId: guest.userId,
    organizationId: personalOrgId,
  });

  const status = await fetchDeletionStatus(owner.token);
  expect(status.canDelete).toBe(false);
  expect(status.blockingSharedOrganizations).toEqual([
    {
      hasActiveBilling: true,
      memberCount: 2,
      organizationId: personalOrgId,
    },
  ]);

  const refused = await submitDeleteAccount(owner.token, {});
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization,
    organizationIds: [personalOrgId],
  });

  const [ownerRow] = await db
    .select({ deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, owner.userId));
  expect(ownerRow?.deletedAt).toBeNull();
  const [billingRow] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, personalOrgId));
  expect(billingRow?.status).not.toBe("purged");

  // Once the other member deletes their own account, the personal org is no
  // longer blocked and owner deletion succeeds.
  const guestDeleted = await submitDeleteAccount(guest.token, {});
  expect(guestDeleted.status).toBe(200);
  const statusAfter = await fetchDeletionStatus(owner.token);
  expect(statusAfter.canDelete).toBe(true);
  expect(statusAfter.blockingSharedOrganizations).toEqual([]);
  const ownerDeleted = await submitDeleteAccount(owner.token, {});
  expect(ownerDeleted.status).toBe(200);
});

test("account delete error codes match wire contract", () => {
  expect(ACCOUNT_DELETE_ERROR_CODES.rootForbidden).toBe(
    "account_delete_root_forbidden",
  );
});
