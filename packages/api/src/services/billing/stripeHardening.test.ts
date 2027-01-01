import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { getSyncBillingTier } from "@tearleads/validators/billing";
import { eq } from "drizzle-orm";
import { activeStripePrice } from "../../../test/helpers/billing/stripeCatalog";
import {
  beginTeam10Upgrade,
  finishTeam10Upgrade,
  readPlanState,
  subscribedOrganization,
  syncOneStripeSeat,
  updateStripeSeatsRow,
} from "../../../test/helpers/billing/stripePlanChangeFixtures";
import { seedRegisteredStripeSeatOrg } from "../../../test/helpers/billing/stripeSeatSyncFixtures";
import {
  REVENUECAT_WEBHOOK_ENV as RC_ENV,
  STRIPE_WEBHOOK_ENV as STRIPE_ENV,
} from "../../../test/helpers/billing/stripeWebhook";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { workersFetch } from "../../../test/helpers/workersFetch";
import {
  runAcquireStripeCheckoutAttemptWorkflow,
  runRequireCheckoutEligibleWorkflow,
} from "../../workflows/billing/stripe/stripeCheckout";
import { resolveStripeSeatBindingOrder } from "../../workflows/billing/stripe/stripeSeatBindingOrder";
import { runBindOrganizationStripeSeatsWorkflow } from "../../workflows/billing/stripe/stripeSeatState";
import { getDefaultApiServiceRuntime } from "../runtime";
import { createStripeCheckoutSession } from "./stripeHostedCheckout";
import { changeStripePlan } from "./stripePlanChange";

const SOLO = getSyncBillingTier("solo");

test("paid Stripe re-subscription after early expiration supersedes expired binding inside its original period", async () => {
  const jan1 = new Date("2026-01-01T00:00:00.000Z");
  const jan10 = new Date("2026-01-10T00:00:00.000Z");
  const jan15 = new Date("2026-01-15T00:00:00.000Z");
  const feb1 = new Date("2026-02-01T00:00:00.000Z");
  const feb15 = new Date("2026-02-15T00:00:00.000Z");
  const newSubId = `sub_new_${crypto.randomUUID()}`;
  const newItemId = `si_new_${crypto.randomUUID()}`;

  const {
    admin,
    organizationId,
    subscriptionId: oldSubId,
    subscriptionItemId: oldItemId,
  } = await seedRegisteredStripeSeatOrg({
    appliedPaidCapacity: 1,
    billingProviderProductId: "price_sync",
    billingSeatCount: 0,
    billingStatus: "disabled",
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    disabledAt: jan10,
    periodEnd: feb1,
    periodStart: jan1,
    provider: "revenuecat",
    subscriptionIdPrefix: "sub_old_",
    subscriptionItemIdPrefix: "si_old_",
  });
  await db
    .update(organizationBilling)
    .set({ providerSubscriptionId: oldSubId })
    .where(eq(organizationBilling.organizationId, organizationId));
  await db.insert(revenuecatWebhookEvents).values({
    appUserId: admin.userId,
    eventId: crypto.randomUUID(),
    eventTimestamp: jan10,
    eventType: "EXPIRATION",
    organizationId,
    originalTransactionId: oldSubId,
    outcome: "applied",
    store: "STRIPE",
    transactionId: oldItemId,
  });

  // New subscription starts Jan 15 (before old sub's Feb 1 end): must be accepted, not dropped as stale.
  expect(
    await runBindOrganizationStripeSeatsWorkflow(
      db,
      {
        billingPeriodEndsAt: feb15,
        billingPeriodStartsAt: jan15,
        customerId: "cus_new",
        organizationId,
        priceId: "price_team_5",
        seatQuantity: 5,
        subscriptionId: newSubId,
        subscriptionItemId: newItemId,
      },
      jan15,
    ),
  ).toEqual({ status: "accepted" });

  // Ancient invoice ending before current started, and overlapping invoice starting strictly before current, are both stale even when currentExpired is true.
  const currentBinding = {
    billingPeriodEndsAt: feb1,
    billingPeriodStartsAt: jan1,
    subscriptionId: oldSubId,
    subscriptionItemId: oldItemId,
  };
  for (const candidate of [
    {
      billingPeriodEndsAt: jan1,
      billingPeriodStartsAt: new Date("2025-12-01T00:00:00.000Z"),
      subscriptionId: "sub_ancient",
      subscriptionItemId: "si_ancient",
    },
    {
      billingPeriodEndsAt: jan15,
      billingPeriodStartsAt: new Date("2025-12-15T00:00:00.000Z"),
      subscriptionId: "sub_older_overlap",
      subscriptionItemId: "si_older_overlap",
    },
  ]) {
    expect(
      resolveStripeSeatBindingOrder({
        billingProviderSubscriptionId: oldSubId,
        candidate,
        current: currentBinding,
        currentExpired: true,
      }),
    ).toBe("stale");
  }
});

test("inline checkout attempt rotates at 22h before Stripe's 23h incomplete_expired cutoff", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const start = new Date("2030-01-01T00:00:00.000Z");

  const first = await runAcquireStripeCheckoutAttemptWorkflow(
    db,
    organizationId,
    admin.userId,
    "inline",
    { createAttemptId: () => "inline-1", now: start, plan: SOLO },
  );
  const rotated = await runAcquireStripeCheckoutAttemptWorkflow(
    db,
    organizationId,
    admin.userId,
    "inline",
    {
      createAttemptId: () => "inline-2",
      now: new Date(start.getTime() + 22 * 60 * 60 * 1_000),
      plan: SOLO,
    },
  );
  expect(first.attemptId).toBe("inline-1");
  expect(rotated.attemptId).toBe("inline-2");
});

test("hosted checkout rotates attempt and expires old session when buyer retries with a new returnUrl", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const createdSessions: Array<{
    key: string | null;
    successUrl: string | null;
  }> = [];
  const expiredIds: string[] = [];
  const openSessions: Array<{
    created: number;
    id: string;
    metadata: { checkoutAttemptId: string };
    status: string;
    success_url: string;
  }> = [];

  const fetchImpl = workersFetch(async (input, init) => {
    const url = new URL(String(input));
    const form = new URLSearchParams(String(init?.body ?? ""));
    if (url.pathname === "/v1/prices/price_sync") {
      return Response.json(activeStripePrice("price_sync", 500));
    }
    if (url.pathname === "/v1/customers/search") {
      return Response.json({ data: [{ id: "cus_hosted" }] });
    }
    if (url.pathname === "/v1/subscriptions") {
      return Response.json({ data: [], has_more: false });
    }
    if (url.pathname === "/v1/subscriptions/search") {
      return Response.json({ data: [], has_more: false });
    }
    if (url.pathname === "/v1/checkout/sessions" && init?.method !== "POST") {
      return Response.json({ data: openSessions, has_more: false });
    }
    const expireMatch = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(
      url.pathname,
    );
    if (expireMatch?.[1]) {
      expiredIds.push(expireMatch[1]);
      for (const s of openSessions) {
        if (s.id === expireMatch[1]) s.status = "expired";
      }
      return Response.json({ id: expireMatch[1], status: "expired" });
    }
    if (url.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
      const id = `cs_${createdSessions.length + 1}`;
      const successUrl = form.get("success_url") ?? "";
      createdSessions.push({
        key: new Headers(init.headers).get("Idempotency-Key"),
        successUrl,
      });
      openSessions.push({
        created: Math.floor(Date.now() / 1_000),
        id,
        metadata: {
          checkoutAttemptId: form.get("metadata[checkoutAttemptId]") ?? "",
        },
        status: "open",
        success_url: successUrl,
      });
      return Response.json({
        id,
        url: `https://checkout.stripe.com/pay/${id}`,
      });
    }
    throw new Error(
      `Unexpected Stripe call: ${init?.method ?? "GET"} ${url.pathname}`,
    );
  });

  const deps = {
    revenueCat: { env: RC_ENV },
    stripe: { env: STRIPE_ENV, fetchImpl },
  };
  const firstUrl = await createStripeCheckoutSession(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { priceId: "price_sync", returnUrl: "https://app.example/billing" },
    deps,
  );
  const secondUrl = await createStripeCheckoutSession(
    getDefaultApiServiceRuntime(),
    organizationId,
    admin.userId,
    { priceId: "price_sync", returnUrl: "https://app.example/org/settings" },
    deps,
  );

  expect(firstUrl).toBe("https://checkout.stripe.com/pay/cs_1");
  expect(secondUrl).toBe("https://checkout.stripe.com/pay/cs_2");
  expect(expiredIds).toEqual(["cs_1"]);
  expect(createdSessions).toHaveLength(2);
  expect(createdSessions[0]?.key).not.toBe(createdSessions[1]?.key);
  expect(createdSessions[1]?.successUrl).toBe(
    "https://app.example/org/settings",
  );
});

test("plan changes reject cancel_at_period_end, non-active status, and mismatched subscription items", async () => {
  const { admin, organizationId, stripe } = await subscribedOrganization({
    seatCount: 5,
  });
  const baseFake = stripe();
  type FakeSubBody = {
    items?: { data: Record<string, unknown>[] };
    [key: string]: unknown;
  };
  const makeMutatedFetch = (mutate: (body: FakeSubBody) => FakeSubBody) =>
    workersFetch(async (request, init) => {
      const res = await baseFake.fetchImpl(request, init);
      const url = new URL(String(request));
      if (
        url.pathname.includes("/v1/subscriptions/") &&
        (init?.method ?? "GET") === "GET"
      ) {
        const body = (await res.json()) as FakeSubBody;
        return Response.json(mutate(body));
      }
      return res;
    });

  for (const mutate of [
    (body: FakeSubBody) => ({
      ...body,
      cancel_at_period_end: true,
    }),
    (body: FakeSubBody) => ({ ...body, status: "past_due" }),
    (body: FakeSubBody) => ({
      ...body,
      metadata: { orgId: "00000000-0000-4000-8000-000000000000" },
    }),
    (body: FakeSubBody) => ({
      ...body,
      items: {
        data: (body.items?.data ?? []).map((item) => ({
          ...item,
          id: "si_mismatched",
        })),
      },
    }),
  ]) {
    for (const targetPrice of ["price_team_10", "price_sync"]) {
      await expect(
        changeStripePlan(
          getDefaultApiServiceRuntime(),
          organizationId,
          admin.userId,
          { currentSeatCount: 5, priceId: targetPrice },
          {
            revenueCat: { env: RC_ENV },
            stripe: { env: STRIPE_ENV, fetchImpl: makeMutatedFetch(mutate) },
          },
        ),
      ).rejects.toMatchObject({
        code: "billing_plan_change_unavailable",
        status: 409,
      });
    }
  }
  expect(baseFake.writes).toEqual([]);
});

test("lapsed-lease upgrade settlement preserves renewal plan and worker recovery updates providerProductId", async () => {
  const { admin, organizationId, stripe } = await subscribedOrganization({
    itemSeatCount: 10,
    seatCount: 5,
  });
  const upgrade = await beginTeam10Upgrade(organizationId, admin.userId);

  // Simulate another worker taking the lapsed lease before settlement completes.
  await updateStripeSeatsRow(organizationId, {
    leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z"),
    leaseId: "worker-other",
  });

  await finishTeam10Upgrade(organizationId, upgrade);

  // Next worker sync must NOT downgrade Stripe from Team 10 back to Team 5.
  const fake = stripe();
  await updateStripeSeatsRow(organizationId, {
    nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"),
  });
  await syncOneStripeSeat(fake.fetchImpl);
  expect(fake.writes).toEqual([]);
  expect(await readPlanState(organizationId)).toMatchObject({
    billing: { seatCount: 10 },
    seats: { appliedPaidCapacity: 10, desiredRenewalQuantity: 10 },
  });

  // Worker recovery of an unrecorded paid upgrade updates organization_billing.providerProductId.
  const second = await subscribedOrganization({
    itemSeatCount: 10,
    seatCount: 5,
  });
  await updateStripeSeatsRow(second.organizationId, {
    nextAttemptAt: new Date("2020-01-01T00:00:00.000Z"),
  });
  await syncOneStripeSeat(second.stripe().fetchImpl);
  expect(await readPlanState(second.organizationId)).toMatchObject({
    billing: { providerProductId: "price_team_10", seatCount: 10 },
  });
});

test("runRequireCheckoutEligibleWorkflow rejects deleting and purged organizations", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  for (const status of ["deleting", "purged"] as const) {
    await db
      .update(organizationBilling)
      .set({ status })
      .where(eq(organizationBilling.organizationId, organizationId));
    for (const purpose of ["checkout", "plans"] as const) {
      await expect(
        runRequireCheckoutEligibleWorkflow(
          db,
          organizationId,
          admin.userId,
          purpose,
        ),
      ).rejects.toMatchObject({ status: 409 });
    }
  }
});
