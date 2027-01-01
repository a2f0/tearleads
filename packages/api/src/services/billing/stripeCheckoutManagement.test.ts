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

async function cancelForRegisteredOrganization(input: {
  readonly beforeCancel?: (organizationId: string) => Promise<void>;
  readonly customer: string;
  readonly status: string;
  readonly subscriptionId: string;
}) {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  await input.beforeCancel?.(organizationId);
  const paths: string[] = [];
  const fetchImpl = createCancelSearchFetch({
    customer: input.customer,
    organizationId,
    paths,
    status: input.status,
    subscriptionId: input.subscriptionId,
    userId: admin.userId,
  });
  const result = await cancelStripeSubscription(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { stripe: { env: STRIPE_ENV, fetchImpl } },
  );
  return { paths, result };
}

test("cancel schedules the period end for the org's live subscription", async () => {
  const { paths, result } = await cancelForRegisteredOrganization({
    customer: "cus_org",
    status: "active",
    subscriptionId: "sub_org",
  });
  expect(result).toEqual({ cancelAt: 1_893_456_000 });
  expect(paths.some((path) => path.endsWith("/subscriptions/sub_org"))).toBe(
    true,
  );
});

test("cancel resolves the Stripe sub_ even when the billing row holds an si_ id", async () => {
  // Reproduce the staging state: the RevenueCat webhook wrote the Stripe
  // subscription ITEM id (si_…) to the billing row, not the sub_… . The old
  // resolver read that column and 404'd; the search-based resolver recovers.
  const { result } = await cancelForRegisteredOrganization({
    beforeCancel: async (organizationId) => {
      await db
        .update(organizationBilling)
        .set({ providerSubscriptionId: "si_item123", status: "active" })
        .where(eq(organizationBilling.organizationId, organizationId));
    },
    customer: "cus_real",
    status: "active",
    subscriptionId: "sub_real",
  });
  expect(result).toEqual({ cancelAt: 1_893_456_000 });
});

test("cancel does nothing when the org has only an incomplete subscription", async () => {
  // An incomplete subscription has nothing to cancel.
  const { paths, result } = await cancelForRegisteredOrganization({
    customer: "cus_1",
    status: "incomplete",
    subscriptionId: "sub_incomplete",
  });
  expect(result).toBeNull();
  expect(paths.every((path) => path.includes("/subscriptions/search"))).toBe(
    true,
  );
});
