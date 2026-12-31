import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import {
  createEnvIsolator,
  registerBillingOrg,
  requestBillingRoute,
} from "../../../test/helpers/billing/billingRouteFixtures";
import {
  readPlanState,
  subscribedOrganization,
} from "../../../test/helpers/billing/stripePlanChangeFixtures";
import { STRIPE_WEBHOOK_ENV as STRIPE_ENV } from "../../../test/helpers/billing/stripeWebhook";
import { createRouteApp } from "../../routeApp";

/**
 * HTTP coverage for `POST /organizations/{id}/billing/stripe/plan`: who may
 * call it and the coded answers an admin acts on. The plan change rules are
 * tested in services/billing/stripePlanChange*.test.ts.
 */

const routeApp = createRouteApp({}, {});
const envIsolator = createEnvIsolator(Object.keys(STRIPE_ENV));

// A developer shell exporting real Stripe credentials must not reach Stripe.
beforeEach(() => envIsolator.clear());
afterEach(() => envIsolator.restore());

function postPlanChange(
  organizationId: string,
  body: { readonly currentSeatCount: number; readonly priceId: string },
  user?: TestUser,
) {
  return requestBillingRoute(
    routeApp,
    `/organizations/${organizationId}/billing/stripe/plan`,
    { body, method: "POST", ...(user ? { user } : {}) },
  );
}

/** Answers Stripe with `fetchImpl` while the request runs. */
async function withStripe(
  fetchImpl: typeof fetch,
  run: () => Response | Promise<Response>,
): Promise<Response> {
  Object.assign(process.env, STRIPE_ENV);
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fetchImpl);
  try {
    return await run();
  } finally {
    fetchSpy.mockRestore();
  }
}

test("changing the plan requires authentication", async () => {
  const response = await postPlanChange(
    "11111111-1111-4111-8111-111111111111",
    { currentSeatCount: 1, priceId: "price_team_5" },
  );
  expect(response.status).toBe(401);
});

test("only an admin of the organization can change its plan", async () => {
  const { organizationId } = await registerBillingOrg();
  const { user: outsider } = await registerBillingOrg();

  const response = await postPlanChange(
    organizationId,
    { currentSeatCount: 1, priceId: "price_team_5" },
    outsider,
  );
  expect([403, 404]).toContain(response.status);
});

test("an unconfigured plan change answers 503 for an admin", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();

  const response = await postPlanChange(
    organizationId,
    { currentSeatCount: 1, priceId: "price_team_5" },
    admin,
  );
  expect(response.status).toBe(503);
});

test("a declined upgrade answers 409 billing_plan_change_payment_failed", async () => {
  const { admin, organizationId, stripe } = await subscribedOrganization({
    seatCount: 5,
  });

  const response = await withStripe(stripe(true).fetchImpl, () =>
    postPlanChange(
      organizationId,
      { currentSeatCount: 5, priceId: "price_team_10" },
      admin,
    ),
  );

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "billing_plan_change_payment_failed",
  });
  expect(await readPlanState(organizationId)).toMatchObject({
    billing: { seatCount: 5 },
  });
});

test("a plan that changed since it was shown answers 409 billing_plan_change_unavailable", async () => {
  const { admin, organizationId, stripe } = await subscribedOrganization({
    seatCount: 5,
  });

  const response = await withStripe(stripe().fetchImpl, () =>
    postPlanChange(
      organizationId,
      { currentSeatCount: 10, priceId: "price_sync" },
      admin,
    ),
  );

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "billing_plan_change_unavailable",
  });
  expect(await readPlanState(organizationId)).toMatchObject({
    seats: { desiredRenewalQuantity: 5 },
  });
});
