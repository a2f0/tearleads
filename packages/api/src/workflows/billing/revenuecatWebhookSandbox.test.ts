import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  buildNativeWebhookEvent,
  expectRevenueCatErrorAlert,
  readRevenueCatEventOutcome,
  registerBuyerWithPersonalOrg,
  seedNativeSubscriptionBinding,
} from "../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { withMutedConsoleWarn } from "../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import {
  expectRevenueCatApplied,
  laterRevenueCatEvent,
  readOrganizationBilling,
  readPendingSeatCount,
  THIRTY_DAYS_MS,
} from "../../../test/helpers/revenuecatWebhook";
import { runRevenueCatWebhookWorkflow } from "./revenuecatWebhook";

/** Covers the native-store sandbox lane used by mobile billing tests. */

async function registerOrganizationAdmin() {
  const { personalOrganizationId, user } = await registerBuyerWithPersonalOrg();
  return { organizationId: personalOrganizationId, user };
}

function appStorePurchase(input: {
  readonly appUserId: string;
  readonly environment?: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly store?: string;
}) {
  return buildNativeWebhookEvent({
    appUserId: input.appUserId,
    ...(input.environment !== undefined
      ? { environment: input.environment }
      : {}),
    eventId: input.eventId,
    organizationId: input.organizationId,
    ...(input.store !== undefined ? { store: input.store } : {}),
    subscriptionId: input.eventId,
  });
}

test("a sandbox store purchase does not activate sync on a production tier", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  const eventId = crypto.randomUUID();

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    appStorePurchase({
      appUserId: user.userId,
      environment: "SANDBOX",
      eventId,
      organizationId,
    }),
    new Date(),
    { env: {} },
  );

  expect(outcome).toEqual({
    reason: "Sandbox environment event ignored on a production-only tier",
    status: "ignored",
  });
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerCustomerId: null,
  });
});

test("a sandbox event is still claimed so RevenueCat stops redelivering it", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  const eventId = crypto.randomUUID();
  const event = appStorePurchase({
    appUserId: user.userId,
    environment: "SANDBOX",
    eventId,
    organizationId,
  });

  await runRevenueCatWebhookWorkflow(db, event, new Date(), { env: {} });

  // Recorded and acknowledged rather than dropped: an unclaimed event would be
  // retried by RevenueCat forever, and an unrecorded one leaves no audit trail
  // of a tester's purchase reaching production.
  expect(await readRevenueCatEventOutcome(eventId)).toBe("ignored");

  const redelivered = await runRevenueCatWebhookWorkflow(
    db,
    event,
    new Date(),
    { env: {} },
  );
  expect(redelivered).toEqual({ status: "duplicate" });
});

test("a sandbox store purchase activates sync on a tier that opts in", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    appStorePurchase({
      appUserId: user.userId,
      environment: "SANDBOX",
      eventId: crypto.randomUUID(),
      organizationId,
    }),
    new Date(),
    { env: { REVENUECAT_ALLOW_SANDBOX_EVENTS: "true" } },
  );

  expect(outcome).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerCustomerId: user.userId,
    status: "active",
  });
});

test("a verified native binding accepts a delayed initial event outside the default organization", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  const eventId = crypto.randomUUID();
  const replacement = await registerOrganizationAdmin();
  await db
    .update(users)
    .set({ defaultOrganizationId: replacement.organizationId })
    .where(eq(users.id, user.userId));
  await seedNativeSubscriptionBinding({
    buyerId: user.userId,
    organizationId,
    seatCount: 1,
    store: "TEST_STORE",
    subscriptionId: eventId,
  });

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    appStorePurchase({
      appUserId: user.userId,
      environment: "SANDBOX",
      eventId,
      organizationId,
      store: "TEST_STORE",
    }),
    new Date(),
    { env: { REVENUECAT_ALLOW_SANDBOX_EVENTS: "true" } },
  );

  expect(outcome).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
});

test("an unknown paid native product is retried with an operator alert", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  const eventId = crypto.randomUUID();
  await expectRevenueCatErrorAlert(
    {
      ...appStorePurchase({
        appUserId: user.userId,
        environment: "PRODUCTION",
        eventId,
        organizationId,
      }),
      product_id: "sync_unmapped_monthly",
    },
    {
      reason: "Event product is not a configured sync billing tier",
      status: "retry",
    },
    `RevenueCat paid grant ${eventId} was not applied: Event product is not a configured sync billing tier`,
  );
});

test("a production store purchase still activates sync", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    appStorePurchase({
      appUserId: user.userId,
      environment: "PRODUCTION",
      eventId: crypto.randomUUID(),
      organizationId,
    }),
    new Date(),
    { env: {} },
  );

  expect(outcome).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
});

test("a bound native renewal survives a buyer default-organization change", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  const initial = appStorePurchase({
    appUserId: user.userId,
    environment: "PRODUCTION",
    eventId: crypto.randomUUID(),
    organizationId,
  });
  await expectRevenueCatApplied(initial, organizationId);
  const replacement = await registerOrganizationAdmin();
  await db
    .update(users)
    .set({ defaultOrganizationId: replacement.organizationId })
    .where(eq(users.id, user.userId));

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, initial.event_timestamp_ms + 1, {
      expiration_at_ms: (initial.expiration_at_ms ?? 0) + THIRTY_DAYS_MS,
      type: "RENEWAL",
    }),
    organizationId,
  );
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerCustomerId: user.userId,
    status: "active",
  });
});

test("a native product change stays pending until its effective event", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  const initial = appStorePurchase({
    appUserId: user.userId,
    environment: "PRODUCTION",
    eventId: crypto.randomUUID(),
    organizationId,
  });
  await expectRevenueCatApplied(initial, organizationId);

  await expectRevenueCatApplied(
    laterRevenueCatEvent(initial, initial.event_timestamp_ms + 1, {
      new_product_id: "sync_team_5_monthly",
      type: "PRODUCT_CHANGE",
    }),
    organizationId,
  );
  expect(await readOrganizationBilling(organizationId)).toMatchObject({
    providerProductId: "sync_solo_monthly",
    seatCount: 1,
  });
  expect(await readPendingSeatCount(organizationId, user.userId)).toBe(5);
});

test("bound lifecycle grants reuse the immutable native tier", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  const initial = appStorePurchase({
    appUserId: user.userId,
    environment: "PRODUCTION",
    eventId: crypto.randomUUID(),
    organizationId,
  });
  await runRevenueCatWebhookWorkflow(db, initial);

  const types = [
    "UNCANCELLATION",
    "SUBSCRIPTION_EXTENDED",
    "TEMPORARY_ENTITLEMENT_GRANT",
  ];
  const lifecycleEvent = { ...initial };
  delete lifecycleEvent.original_transaction_id;
  delete lifecycleEvent.product_id;
  for (const [index, type] of types.entries()) {
    await expectRevenueCatApplied(
      laterRevenueCatEvent(
        lifecycleEvent,
        initial.event_timestamp_ms + index + 1,
        { type },
      ),
      organizationId,
    );
    expect(await readOrganizationBilling(organizationId)).toMatchObject({
      providerProductId: "sync_solo_monthly",
      providerSubscriptionId: initial.original_transaction_id,
      seatCount: 1,
    });
  }
});

test("unknown and missing stores require the personal-organization policy", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  const replacement = await registerOrganizationAdmin();
  await db
    .update(users)
    .set({ defaultOrganizationId: replacement.organizationId })
    .where(eq(users.id, user.userId));

  for (const store of ["UNKNOWN_STORE", undefined]) {
    const event = appStorePurchase({
      appUserId: user.userId,
      environment: "PRODUCTION",
      eventId: crypto.randomUUID(),
      organizationId,
      ...(store ? { store } : {}),
    });
    if (store === undefined) {
      delete event.store;
    }
    expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual({
      reason:
        "Native purchases may only fund the buyer's personal organization",
      status: "ignored",
    });
  }
});

test("an anonymous native buyer id is claimed without reaching the UUID query", async () => {
  const { organizationId } = await registerOrganizationAdmin();
  const eventId = crypto.randomUUID();

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    appStorePurchase({
      appUserId: "$RCAnonymousID:anonymous-buyer",
      environment: "PRODUCTION",
      eventId,
      organizationId,
    }),
    new Date(),
    { env: {} },
  );

  expect(outcome).toEqual({
    reason: "Native purchase buyer is not a Tearleads user",
    status: "ignored",
  });
  expect(await readRevenueCatEventOutcome(eventId)).toBe("ignored");
});

test("a store purchase with no environment is treated as production", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();

  const outcome = await runRevenueCatWebhookWorkflow(
    db,
    appStorePurchase({
      appUserId: user.userId,
      eventId: crypto.randomUUID(),
      organizationId,
    }),
    new Date(),
    { env: {} },
  );

  // RevenueCat has not always sent the field; a redelivered old event must keep
  // its original paid meaning rather than being discarded.
  expect(outcome).toEqual({
    billingStatus: "active",
    organizationId,
    status: "applied",
  });
});

test("an ordinary production ignore does not warn as a sandbox drop", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  await withMutedConsoleWarn(async (warningSpy) => {
    // CANCELLATION only turns off auto-renew, so it is ignored — routine live
    // traffic that happens to carry an environment. Warning on every such event
    // would drown the signal the sandbox log exists to provide.
    const outcome = await runRevenueCatWebhookWorkflow(
      db,
      {
        ...appStorePurchase({
          appUserId: user.userId,
          environment: "PRODUCTION",
          eventId: crypto.randomUUID(),
          organizationId,
        }),
        type: "CANCELLATION",
      },
      new Date(),
      { env: {} },
    );
    expect(outcome.status).toBe("ignored");
    expect(warningSpy).not.toHaveBeenCalled();
  });
});

test("an ignored sandbox event is logged so the drop is visible", async () => {
  const { organizationId, user } = await registerOrganizationAdmin();
  await withMutedConsoleWarn(async (warningSpy) => {
    await runRevenueCatWebhookWorkflow(
      db,
      appStorePurchase({
        appUserId: user.userId,
        environment: "SANDBOX",
        eventId: crypto.randomUUID(),
        organizationId,
      }),
      new Date(),
      { env: {} },
    );
    expect(warningSpy).toHaveBeenCalledTimes(1);
    const rendered = (warningSpy.mock.calls[0] ?? []).map(String).join(" ");
    expect(rendered).toContain("SANDBOX");
    expect(rendered).toContain("APP_STORE");
  });
});
