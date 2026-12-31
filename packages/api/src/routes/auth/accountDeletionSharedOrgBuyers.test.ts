import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  ACCOUNT_DELETE_ERROR_CODES,
  type DeleteAccountResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  createSharedOrganizationForAccountDeletion,
  createStripeAccountDeletionRoute,
  expectStripeOutageFailsClosed,
  fetchDeletionStatus,
  readRosterEntryStatus,
  readUserDeletedAt,
  STRIPE_TEST_ENV,
  seedStripePersonalBilling,
  submitDeleteAccount,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import {
  addMemberGroupUser,
  removeMemberGroupUser,
} from "../../../test/helpers/organizations/organizationMember";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";

type BuyerRole = "co-admin" | "demoted" | "removed";

function createCancellingStripeApp(input: {
  readonly cancelledSubs: string[];
  readonly currentPeriodEndsAt: Date;
  readonly customerId: string;
  readonly organizationId: string;
  readonly subscriptionId: string;
  readonly userId: string;
}) {
  return createStripeAccountDeletionRoute({
    stripe: {
      env: STRIPE_TEST_ENV,
      fetchImpl: (async (req: RequestInfo | URL, init?: RequestInit) => {
        const url = String(req);
        const method = init?.method ?? "GET";
        if (
          method === "GET" &&
          url.includes(`/v1/subscriptions/${input.subscriptionId}`)
        ) {
          return new Response(
            JSON.stringify({
              customer: input.customerId,
              id: input.subscriptionId,
              metadata: { orgId: input.organizationId, userId: input.userId },
              status: "active",
            }),
          );
        }
        if (
          method === "POST" &&
          url.includes(`/v1/subscriptions/${input.subscriptionId}`)
        ) {
          input.cancelledSubs.push(input.subscriptionId);
          return new Response(
            JSON.stringify({
              cancel_at: Math.floor(input.currentPeriodEndsAt.getTime() / 1000),
              id: input.subscriptionId,
            }),
          );
        }
        if (
          method === "GET" &&
          (url.includes("/v1/checkout/sessions?") ||
            url.includes("/v1/subscriptions?") ||
            url.includes("/v1/subscriptions/search") ||
            url.includes("/v1/customers/search"))
        ) {
          return new Response(JSON.stringify({ data: [], has_more: false }));
        }
        return new Response(`unexpected stripe request: ${method} ${url}`, {
          status: 500,
        });
      }) as unknown as typeof fetch,
    },
  });
}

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
    const app = createCancellingStripeApp({
      cancelledSubs,
      currentPeriodEndsAt,
      customerId,
      organizationId: sharedOrgId,
      subscriptionId,
      userId: buyer.userId,
    });

    const status = await fetchDeletionStatus(buyer.token, app);
    expect(status.canDelete).toBe(true);
    expect(status.blockingSharedOrganizations).toEqual([]);
    expect(status.personalBilling.canCancelDirectly).toBe(true);

    const deleteRes = await submitDeleteAccount(buyer.token, {}, app);
    expect(deleteRes.status).toBe(200);
    const body = (await deleteRes.json()) as DeleteAccountResponse;
    expect(body.deleted).toBe(true);
    expect(body.stripeSubscriptionCancelled).toBe(true);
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
    await db
      .update(organizationBilling)
      .set({
        currentPeriodEndsAt: futureEnd,
        provider: "revenuecat",
        providerCustomerId: buyer.userId,
        providerProductId: "sync_solo_monthly",
        status: "active",
      })
      .where(eq(organizationBilling.organizationId, sharedOrgId));

    const status = await fetchDeletionStatus(buyer.token);
    expect(status.canDelete).toBe(true);
    expect(status.blockingSharedOrganizations).toEqual([]);
    expect(status.personalBilling.hasActiveNativeSubscription).toBe(true);

    const refused = await submitDeleteAccount(buyer.token, {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: ACCOUNT_DELETE_ERROR_CODES.nativeSubscriptionAcknowledgementRequired,
    });
    expect(await readUserDeletedAt(buyer.userId)).toBeNull();

    const accepted = await submitDeleteAccount(buyer.token, {
      acknowledgeActiveNativeSubscription: true,
    });
    expect(accepted.status).toBe(200);
    expect(await readUserDeletedAt(buyer.userId)).not.toBeNull();

    const [sharedBilling] = await db
      .select({ status: organizationBilling.status })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, sharedOrgId));
    expect(sharedBilling?.status).toBe("active");
  }
});
