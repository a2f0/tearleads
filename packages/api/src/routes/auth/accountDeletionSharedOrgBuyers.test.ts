import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  createSharedOrganizationForAccountDeletion,
  createStripeSubscriptionCancelApp,
  expectDeleteAccountCancelsStripe,
  expectNativeSubscriptionAckForDeletion,
  expectStripeOutageFailsClosed,
  fetchDeletionStatus,
  readRosterEntryStatus,
  readUserDeletedAt,
  seedActiveNativeBilling,
  seedStripePersonalBilling,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import {
  addMemberGroupUser,
  removeMemberGroupUser,
} from "../../../test/helpers/organizations/organizationMember";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";

type BuyerRole = "co-admin" | "demoted" | "removed";

async function seedSharedOrgWithBuyerRole(role: BuyerRole) {
  const survivingAdmin = createTestUser();
  const buyer = createTestUser();
  await registerAndAuthenticateWithOrganization(survivingAdmin);
  await registerAndAuthenticateWithOrganization(buyer);

  const sharedOrgId = await createSharedOrganizationForAccountDeletion(
    survivingAdmin,
    { activateBilling: true },
  );
  if (role === "co-admin") {
    await addUserToAdminGroup({
      actor: survivingAdmin,
      member: buyer,
      organizationId: sharedOrgId,
    });
  } else {
    await addMemberGroupUser({
      actor: survivingAdmin,
      memberUserId: buyer.userId,
      organizationId: sharedOrgId,
    });
    if (role === "removed") {
      await removeMemberGroupUser({
        actor: survivingAdmin,
        memberUserId: buyer.userId,
        organizationId: sharedOrgId,
      });
    }
  }
  return { buyer, sharedOrgId, survivingAdmin };
}

for (const role of ["co-admin", "demoted", "removed"] as const) {
  test(`cancels shared-org Stripe subscription at period end for a ${role} buyer without blocking deletion or disabling the shared org`, async () => {
    const { buyer, sharedOrgId, survivingAdmin } =
      await seedSharedOrgWithBuyerRole(role);
    const currentPeriodEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const { customerId, subscriptionId } = await seedStripePersonalBilling({
      currentPeriodEndsAt,
      organizationId: sharedOrgId,
      userId: buyer.userId,
    });

    // Keep an active checkout attempt owned by `survivingAdmin` to prove
    // buyer deletion never wipes another admin's checkout reservation.
    await db
      .update(organizationBilling)
      .set({
        checkoutAttemptExpiresAt: currentPeriodEndsAt,
        checkoutAttemptId: "att_other_admin_active",
        checkoutAttemptMode: "hosted",
        checkoutAttemptSeatQuantity: 2,
        checkoutAttemptStartedAt: new Date(),
        checkoutAttemptUserId: survivingAdmin.userId,
      })
      .where(eq(organizationBilling.organizationId, sharedOrgId));

    await expectStripeOutageFailsClosed({
      token: buyer.token,
      userId: buyer.userId,
    });

    const cancelledSubs: string[] = [];
    const app = createStripeSubscriptionCancelApp({
      allowDirectLookup: true,
      cancelAtSeconds: Math.floor(currentPeriodEndsAt.getTime() / 1000),
      customerId,
      onCancel: () => {
        cancelledSubs.push(subscriptionId);
      },
      organizationId: sharedOrgId,
      search: "empty",
      subscriptionId,
      userId: buyer.userId,
    });

    const status = await fetchDeletionStatus(buyer.token, app);
    expect(status.canDelete).toBe(true);
    expect(status.blockingSharedOrganizations).toEqual([]);
    expect(status.personalBilling.canCancelDirectly).toBe(true);

    const body = await expectDeleteAccountCancelsStripe(buyer, app);
    expect(body.disabledSharedOrganizationIds).toEqual(
      role === "removed" ? [] : [sharedOrgId],
    );
    expect(cancelledSubs).toEqual([subscriptionId]);
    expect(await readUserDeletedAt(buyer.userId)).not.toBeNull();

    const [sharedBilling] = await db
      .select({
        checkoutAttemptId: organizationBilling.checkoutAttemptId,
        checkoutAttemptUserId: organizationBilling.checkoutAttemptUserId,
        status: organizationBilling.status,
      })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, sharedOrgId));
    expect(sharedBilling).toEqual({
      checkoutAttemptId: "att_other_admin_active",
      checkoutAttemptUserId: survivingAdmin.userId,
      status: "active",
    });
    expect(await readRosterEntryStatus(sharedOrgId, buyer.userId)).toBe(
      "disabled",
    );
  });
}

test("requires native acknowledgement without hard-blocking for a co-admin or removed native shared-org buyer", async () => {
  for (const role of ["co-admin", "removed"] as const) {
    const { buyer, sharedOrgId } = await seedSharedOrgWithBuyerRole(role);
    const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await seedActiveNativeBilling({
      currentPeriodEndsAt: futureEnd,
      organizationId: sharedOrgId,
      productId: "sync_solo_monthly",
      userId: buyer.userId,
    });

    const status = await fetchDeletionStatus(buyer.token);
    expect(status.canDelete).toBe(true);
    expect(status.blockingSharedOrganizations).toEqual([]);
    expect(status.personalBilling.hasActiveNativeSubscription).toBe(true);

    await expectNativeSubscriptionAckForDeletion(buyer);

    const [sharedBilling] = await db
      .select({ status: organizationBilling.status })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, sharedOrgId));
    expect(sharedBilling?.status).toBe("active");
  }
});
