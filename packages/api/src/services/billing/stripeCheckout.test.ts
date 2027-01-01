import { expect, test } from "bun:test";

import { db } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { activeStripePrice } from "../../../test/helpers/billing/stripeCatalog";
import {
  REVENUECAT_WEBHOOK_ENV as REVENUECAT_ENV,
  createRespondingFetch as respondingFetch,
  STRIPE_WEBHOOK_ENV as STRIPE_ENV,
} from "../../../test/helpers/billing/stripeWebhook";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { getDefaultApiServiceRuntime } from "../runtime";
import { createStripeCheckout } from "./stripeCheckout";
import { createStripeCheckoutSession } from "./stripeHostedCheckout";

const STRIPE_SOLO_PRICE = activeStripePrice("price_sync", 500);

function startHostedCheckout(input: {
  readonly organizationId: string;
  readonly responses: Array<{
    readonly body: unknown;
    readonly status?: number;
  }>;
  readonly urls?: string[];
  readonly userId: string;
}) {
  return createStripeCheckoutSession(
    getDefaultApiServiceRuntime(),
    input.organizationId,
    input.userId,
    { priceId: "price_sync", returnUrl: "https://app.example/billing" },
    {
      stripe: {
        env: STRIPE_ENV,
        fetchImpl: respondingFetch(input.responses, input.urls ?? []),
      },
      revenueCat: { env: REVENUECAT_ENV },
    },
  );
}

test("the hosted checkout session returns the Stripe page URL", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const urls: string[] = [];

  const url = await startHostedCheckout({
    organizationId,
    responses: [
      { body: STRIPE_SOLO_PRICE }, // the plan is still offered
      { body: { data: [] } }, // no existing customer
      { body: { id: "cus_new" } }, // customer create
      { body: { data: [], has_more: false } }, // no stale checkout
      { body: { data: [], has_more: false } }, // no stale page
      { body: { data: [], has_more: false } }, // no Stripe duplicate
      { body: STRIPE_SOLO_PRICE },
      {
        body: {
          id: "cs_1",
          url: "https://checkout.stripe.com/pay/cs_1",
        },
      },
    ],
    urls,
    userId: admin.userId,
  });

  expect(url).toBe("https://checkout.stripe.com/pay/cs_1");
  expect(urls.at(-1)).toBe("POST https://api.stripe.com/v1/checkout/sessions");
});

test("the hosted checkout 409s when Stripe already holds a live subscription", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  // The local status can lag Stripe (webhook outage); the Stripe-side search
  // must still catch the live subscription and refuse a second one. The session
  // create must never fire.
  const urls: string[] = [];
  await expect(
    startHostedCheckout({
      organizationId,
      responses: [
        { body: STRIPE_SOLO_PRICE }, // the plan is still offered
        { body: { data: [{ id: "cus_1" }] } },
        // Nothing of the buyer's from another attempt to retire.
        { body: { data: [], has_more: false } },
        { body: { data: [], has_more: false } },
        {
          body: {
            data: [
              {
                id: "sub_live",
                status: "active",
                customer: "cus_live",
                metadata: { orgId: organizationId, userId: admin.userId },
              },
            ],
            has_more: false,
          },
        },
      ],
      urls,
      userId: admin.userId,
    }),
  ).rejects.toMatchObject({
    message: "The organization already has an active subscription",
    status: 409,
  });
  // Refused at the duplicate guard: no Session was created after it.
  expect(urls.at(-1)).toContain("/v1/subscriptions/search");
});

test("the hosted checkout refuses an already-active organization", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  // Same eligibility guard as the inline checkout — a second subscription
  // would double-bill — and it runs before any Stripe call.
  await db
    .update(organizationBilling)
    .set({ status: "active" })
    .where(eq(organizationBilling.organizationId, organizationId));

  await expect(
    startHostedCheckout({
      organizationId,
      responses: [],
      userId: admin.userId,
    }),
  ).rejects.toMatchObject({ status: 409 });
});

test("a Stripe-side live subscription makes checkout a 409", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const fullEnv = {
    ...STRIPE_ENV,
    ...REVENUECAT_ENV,
    REVENUECAT_STRIPE_PUBLIC_API_KEY: "strp",
  };
  const responses = [
    STRIPE_SOLO_PRICE, // the plan is still offered
    { data: [{ id: "cus_1" }] },
    // The buyer's own subscriptions and pages: nothing from another attempt
    // to retire.
    { data: [], has_more: false },
    { data: [], has_more: false },
    STRIPE_SOLO_PRICE,
    { data: [{ id: "sub_live", status: "active" }], has_more: false },
  ];
  const conflictFetch = (async (_input: RequestInfo | URL) =>
    new Response(JSON.stringify(responses.shift() ?? {}))) as typeof fetch;

  // Our billing row may lag (e.g. webhook outage), but Stripe already holds
  // a live subscription for the org — a second checkout would double-bill.
  await expect(
    createStripeCheckout(
      getDefaultApiServiceRuntime(),
      organizationId,
      admin.userId,
      "price_sync",
      {
        stripe: { env: fullEnv, fetchImpl: conflictFetch },
        revenueCat: { env: fullEnv },
      },
    ),
  ).rejects.toMatchObject({
    message: "The organization already has an active subscription",
    status: 409,
  });
});
