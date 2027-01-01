import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { STRIPE_WEBHOOK_ENV as STRIPE_ENV } from "../../../test/helpers/billing/stripeWebhook";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { getDefaultApiServiceRuntime } from "../runtime";
import { cancelStripeSubscription } from "./stripeCheckout";

function createCancelSearchFetch(input: {
  readonly customer: string;
  readonly organizationId: string;
  readonly paths?: string[];
  readonly status: string;
  readonly subscriptionId: string;
  readonly userId: string;
}): typeof fetch {
  return (async (request: RequestInfo | URL) => {
    const path = String(request);
    input.paths?.push(path);
    if (path.includes("/subscriptions/search")) {
      return Response.json({
        data: [
          {
            id: input.subscriptionId,
            status: input.status,
            customer: input.customer,
            metadata: { userId: input.userId, orgId: input.organizationId },
          },
        ],
        has_more: false,
      });
    }
    return Response.json({
      id: input.subscriptionId,
      cancel_at: 1_893_456_000,
    });
  }) as typeof fetch;
}

test("cancel schedules the period end for the org's live subscription", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const paths: string[] = [];
  const cancelFetch = createCancelSearchFetch({
    customer: "cus_org",
    organizationId,
    paths,
    status: "active",
    subscriptionId: "sub_org",
    userId: admin.userId,
  });

  const result = await cancelStripeSubscription(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { stripe: { env: STRIPE_ENV, fetchImpl: cancelFetch } },
  );
  expect(result).toEqual({ cancelAt: 1_893_456_000 });
  expect(paths.some((path) => path.endsWith("/subscriptions/sub_org"))).toBe(
    true,
  );
});

test("cancel resolves the Stripe sub_ even when the billing row holds an si_ id", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  // Reproduce the staging state: the RevenueCat webhook wrote the Stripe
  // subscription ITEM id (si_…) to the billing row, not the sub_… . The old
  // resolver read that column and 404'd; the search-based resolver recovers.
  await db
    .update(organizationBilling)
    .set({ providerSubscriptionId: "si_item123", status: "active" })
    .where(eq(organizationBilling.organizationId, organizationId));
  const fetchImpl = createCancelSearchFetch({
    customer: "cus_real",
    organizationId,
    status: "active",
    subscriptionId: "sub_real",
    userId: admin.userId,
  });

  const result = await cancelStripeSubscription(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { stripe: { env: STRIPE_ENV, fetchImpl } },
  );
  expect(result).toEqual({ cancelAt: 1_893_456_000 });
});

test("cancel does nothing when the org has only an incomplete subscription", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  // An incomplete subscription has nothing to cancel.
  const paths: string[] = [];
  const incompleteFetch = createCancelSearchFetch({
    customer: "cus_1",
    organizationId,
    paths,
    status: "incomplete",
    subscriptionId: "sub_incomplete",
    userId: admin.userId,
  });

  const result = await cancelStripeSubscription(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { stripe: { env: STRIPE_ENV, fetchImpl: incompleteFetch } },
  );
  expect(result).toBeNull();
  expect(paths.every((path) => path.includes("/subscriptions/search"))).toBe(
    true,
  );
});
