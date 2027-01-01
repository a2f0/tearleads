import { beforeAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBillingStripeSeats,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../test/helpers/api";
import {
  registerBillingOrg,
  withIsolatedEnv,
} from "../../../test/helpers/billing/billingRouteFixtures";
import {
  expectWebhookEventUnclaimed,
  registerLocalPersonalOrg,
} from "../../../test/helpers/billing/billingWorkflowFixtures";
import {
  addSyntheticMember,
  postRevenueCatWebhook as postWebhook,
  readOrganizationBilling as readBilling,
  THIRTY_DAYS_MS,
  REVENUECAT_WEBHOOK_SECRET as WEBHOOK_SECRET,
  revenuecatWebhookBody as webhookBody,
} from "../../../test/helpers/billing/revenuecatWebhook";
import { setTestOrganizationBillingLocal } from "../../../test/helpers/organizations/organizationBilling";
import { runRevenueCatWebhookWorkflow } from "../../workflows/billing/revenuecat/revenuecatWebhook";

const AUTH_ENV_KEY = "REVENUECAT_WEBHOOK_AUTH_HEADER";

beforeAll(() => {
  process.env[AUTH_ENV_KEY] = WEBHOOK_SECRET;
});

async function expectWebhookOutcome(
  input: Parameters<typeof webhookBody>[0] | string,
  outcome: "applied" | "duplicate" | "ignored",
) {
  const payload = typeof input === "string" ? input : webhookBody(input);
  const response = await postWebhook(payload);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ received: true, outcome });
}

async function registerLocalCustomOrg() {
  const { organizationId: personalOrganizationId, user: admin } =
    await registerBillingOrg();
  const request = await createOrganizationRequestBody(admin);
  const created = await submitCreateOrganization(admin, request);
  expect(created.status).toBe(200);
  await setTestOrganizationBillingLocal(request.organizationId);
  return {
    admin,
    organizationId: request.organizationId,
    personalOrganizationId,
  };
}

async function applyPurchaseThenExpiration(input: {
  readonly deltaMs: number;
  readonly expectedExpirationOutcome: "applied" | "ignored";
  readonly expectedFinalStatus: "active" | "disabled";
}) {
  const { organizationId, user: admin } = await registerLocalPersonalOrg();
  const base = Date.now();
  await expectWebhookOutcome(
    {
      appUserId: admin.userId,
      eventTimestampMs: base,
      organizationId,
      type: "INITIAL_PURCHASE",
    },
    "applied",
  );
  await expectWebhookOutcome(
    {
      appUserId: admin.userId,
      eventTimestampMs: base + input.deltaMs,
      organizationId,
      type: "EXPIRATION",
    },
    input.expectedExpirationOutcome,
  );
  expect((await readBilling(organizationId)).status).toBe(
    input.expectedFinalStatus,
  );
}

test("rejects a webhook with a missing or wrong authorization header", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();

  const missing = await postWebhook(
    webhookBody({ appUserId: admin.userId, organizationId, type: "RENEWAL" }),
    null,
  );
  expect(missing.status).toBe(401);

  const wrong = await postWebhook(
    webhookBody({ appUserId: admin.userId, organizationId, type: "RENEWAL" }),
    "Bearer nope",
  );
  expect(wrong.status).toBe(401);
});

test("rejects a malformed webhook payload", async () => {
  const invalidJson = await postWebhook("not json");
  expect(invalidJson.status).toBe(400);

  const missingEvent = await postWebhook(
    JSON.stringify({ api_version: "1.0" }),
  );
  expect(missingEvent.status).toBe(400);

  const invalidTimestamp = await postWebhook(
    webhookBody({
      appUserId: crypto.randomUUID(),
      eventTimestampMs: 9_000_000_000_000_000,
      organizationId: crypto.randomUUID(),
      type: "RENEWAL",
    }),
  );
  expect(invalidTimestamp.status).toBe(400);
});

test("an admin purchase activates org sync and records the provider", async () => {
  const { organizationId, user: admin } = await registerLocalPersonalOrg();
  const purchasedAtMs = Date.now();
  const expirationAtMs = Date.now() + THIRTY_DAYS_MS;

  await expectWebhookOutcome(
    {
      appUserId: admin.userId,
      expirationAtMs,
      originalTransactionId: "original-transaction-1",
      organizationId,
      productId: "sync_solo_monthly",
      purchasedAtMs,
      store: "APP_STORE",
      transactionId: "transaction-1",
      type: "INITIAL_PURCHASE",
    },
    "applied",
  );

  const billing = await readBilling(organizationId);
  expect(billing.status).toBe("active");
  expect(billing.provider).toBe("revenuecat");
  expect(billing.providerCustomerId).toBe(admin.userId);
  expect(billing.providerSubscriptionId).toBe("original-transaction-1");
  expect(billing.providerProductId).toBe("sync_solo_monthly");
  expect(billing.providerTransactionId).toBe("transaction-1");
  expect(billing.entitlementId).toBe("sync");
  expect(billing.currentPeriodStartsAt?.getTime()).toBe(purchasedAtMs);
  expect(billing.currentPeriodEndsAt?.getTime()).toBe(expirationAtMs);
  expect(billing.seatCount).toBe(1);
  expect(billing.disabledAt).toBeNull();
  expect(billing.purgeAfter).toBeNull();
});

async function expectInitialPurchaseOutcome(
  input: Omit<Parameters<typeof webhookBody>[0], "type">,
  outcome: "applied" | "ignored",
  expectedBilling: Record<string, unknown>,
) {
  await expectWebhookOutcome({ ...input, type: "INITIAL_PURCHASE" }, outcome);
  expect(await readBilling(input.organizationId)).toMatchObject(
    expectedBilling,
  );
}

test("a native team purchase grants the fixed tier capacity", async () => {
  const { organizationId, user: admin } = await registerLocalPersonalOrg();

  await expectInitialPurchaseOutcome(
    {
      appUserId: admin.userId,
      organizationId,
      productId: "sync_team_5_monthly",
      store: "APP_STORE",
    },
    "applied",
    {
      providerProductId: "sync_team_5_monthly",
      seatCount: 5,
      status: "active",
    },
  );
});

test("a paid native tier activates but freezes an oversized roster", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await addSyntheticMember(admin, organizationId);
  await setTestOrganizationBillingLocal(organizationId);
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));

  await expectInitialPurchaseOutcome(
    {
      appUserId: admin.userId,
      organizationId,
      productId: "sync_solo_monthly",
      store: "APP_STORE",
    },
    "applied",
    {
      providerCustomerId: admin.userId,
      providerProductId: "sync_solo_monthly",
      seatCount: 1,
      status: "active",
    },
  );
  const staleStripeRows = await db
    .select({ id: organizationBillingStripeSeats.id })
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  expect(staleStripeRows).toHaveLength(0);
});

test("a native purchase cannot fund a custom organization", async () => {
  const { admin, organizationId, personalOrganizationId } =
    await registerLocalCustomOrg();
  expect(organizationId).not.toBe(personalOrganizationId);

  await expectInitialPurchaseOutcome(
    {
      appUserId: admin.userId,
      organizationId,
      productId: "sync_team_5_monthly",
      store: "APP_STORE",
    },
    "ignored",
    {
      providerCustomerId: null,
      status: "local",
    },
  );
});

test("a promotional grant can fund an admin's custom organization", async () => {
  const { admin, organizationId } = await registerLocalCustomOrg();

  await expectInitialPurchaseOutcome(
    {
      appUserId: admin.userId,
      organizationId,
      productId: "sync_team_5_monthly",
      store: "PROMOTIONAL",
    },
    "applied",
    {
      providerCustomerId: admin.userId,
      providerProductId: "promotional:sync_team_5_monthly",
      seatCount: 5,
      status: "active",
    },
  );
});

test("a duplicate event id is processed only once", async () => {
  const { organizationId, user: admin } = await registerLocalPersonalOrg();
  const eventId = crypto.randomUUID();
  const body = webhookBody({
    appUserId: admin.userId,
    eventId,
    organizationId,
    type: "INITIAL_PURCHASE",
  });

  await expectWebhookOutcome(body, "applied");
  await expectWebhookOutcome(body, "duplicate");

  const rows = await db
    .select({ id: revenuecatWebhookEvents.id })
    .from(revenuecatWebhookEvents)
    .where(eq(revenuecatWebhookEvents.eventId, eventId));
  expect(rows).toHaveLength(1);
});

test("a non-admin buyer is ignored and does not activate sync", async () => {
  const { organizationId } = await registerLocalPersonalOrg();
  const { user: intruder } = await registerBillingOrg();

  await expectWebhookOutcome(
    {
      appUserId: intruder.userId,
      organizationId,
      type: "INITIAL_PURCHASE",
    },
    "ignored",
  );
  const billing = await readBilling(organizationId);
  expect(billing.status).toBe("local");
  expect(billing.providerCustomerId).toBeNull();
});

test("a cancellation leaves an active subscription untouched", async () => {
  const { organizationId, user: admin } = await registerLocalPersonalOrg();

  await expectWebhookOutcome(
    {
      appUserId: admin.userId,
      organizationId,
      type: "INITIAL_PURCHASE",
    },
    "applied",
  );
  await expectWebhookOutcome(
    {
      appUserId: admin.userId,
      organizationId,
      type: "CANCELLATION",
    },
    "ignored",
  );
  expect((await readBilling(organizationId)).status).toBe("active");
});

test("a stale out-of-order event does not overwrite newer applied billing", async () => {
  // A late pre-purchase EXPIRATION must not disable the fresh purchase.
  await applyPurchaseThenExpiration({
    deltaMs: -60_000,
    expectedExpirationOutcome: "ignored",
    expectedFinalStatus: "active",
  });
});

test("an expired grant event records ignored and does not activate sync", async () => {
  const { organizationId, user: admin } = await registerLocalPersonalOrg();

  await expectWebhookOutcome(
    {
      appUserId: admin.userId,
      eventTimestampMs: Date.now(),
      expirationAtMs: Date.now() - 60_000,
      organizationId,
      type: "INITIAL_PURCHASE",
    },
    "ignored",
  );
  expect((await readBilling(organizationId)).status).toBe("local");
});

test("a newer event still applies after an older one", async () => {
  await applyPurchaseThenExpiration({
    deltaMs: 60_000,
    expectedExpirationOutcome: "applied",
    expectedFinalStatus: "disabled",
  });
});

test("the webhook fails closed when the shared secret is not configured", async () => {
  await withIsolatedEnv({ [AUTH_ENV_KEY]: undefined }, async () => {
    const response = await postWebhook(
      webhookBody({
        appUserId: crypto.randomUUID(),
        organizationId: crypto.randomUUID(),
        type: "RENEWAL",
      }),
      "Bearer anything",
    );
    expect(response.status).toBe(503);
  });
});

test("a Stripe-store grant defers end-to-end when the lookup fails", async () => {
  const { organizationId, user } = await registerBillingOrg();
  const eventId = crypto.randomUUID();

  const failingFetch = (async (
    _input: RequestInfo | URL,
    _init?: RequestInit,
  ) => new Response("{}", { status: 500 })) as typeof fetch;
  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    {
      app_user_id: user.userId,
      entitlement_ids: ["sync"],
      event_timestamp_ms: Date.now(),
      expiration_at_ms: Date.now() + THIRTY_DAYS_MS,
      id: eventId,
      product_id: "p",
      store: "STRIPE",
      original_transaction_id: "sub_defer",
      subscriber_attributes: { orgId: { value: organizationId } },
      type: "INITIAL_PURCHASE",
    },
    new Date(),
    {
      stripe: {
        env: { STRIPE_SECRET_KEY: "sk", STRIPE_SYNC_SOLO_PRICE_ID: "p" },
        fetchImpl: failingFetch,
      },
    },
  );

  // An unreadable binding must defer without mutable attribution or claiming.
  expect(outcome).toEqual({
    status: "retry",
    reason: "Stripe subscription lookup failed for a Stripe-store event",
  });
  await expectWebhookEventUnclaimed(eventId);
});
