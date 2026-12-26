import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { readStripeSeatBinding } from "../../../test/helpers/billing/revenuecatWorkflowFixtures";
import {
  buildStripeSeatBinding,
  seedStripeSeatScenario,
} from "../../../test/helpers/billing/stripeWorkflowFixtures";
import { organizationSeatPeriodKey } from "../../billing/organizationBilling";
import {
  requestOrganizationStripeSeatSync,
  runBindOrganizationStripeSeatsWorkflow,
  runRecordStripeSeatRenewalWorkflow,
} from "./stripeSeatState";

const TRIAL_END = new Date("2026-07-20T00:00:00.000Z");
const OLD_START = new Date("2026-07-01T00:00:00.000Z");
const OLD_END = new Date("2026-08-01T00:00:00.000Z");
const NEW_START = OLD_END;
const NEW_END = new Date("2026-09-01T00:00:00.000Z");
const NOW = new Date("2026-08-01T00:00:01.000Z");

function trialPeriodKey(): string {
  return organizationSeatPeriodKey({
    currentPeriodEndsAt: null,
    currentPeriodStartsAt: null,
    status: "trialing",
    trialEndsAt: TRIAL_END,
  });
}

function paidPeriodKey(startsAt: Date, endsAt: Date): string {
  return organizationSeatPeriodKey({
    currentPeriodEndsAt: endsAt,
    currentPeriodStartsAt: startsAt,
    status: "active",
    trialEndsAt: null,
  });
}

test("initial paid binding does not inherit a removed trial seat", async () => {
  const trialKey = trialPeriodKey();
  const organizationId = await seedStripeSeatScenario({
    billing: {
      seatCount: 5,
      seatPeriodKey: trialKey,
      status: "trialing",
      trialEndsAt: TRIAL_END,
    },
    seats: {
      appliedPaidCapacity: 5,
      appliedSeatPeriodKey: trialKey,
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 1,
      desiredRevision: 1,
      desiredSeatPeriodKey: trialKey,
      inFlightOperationId: "trial-operation",
      inFlightTargetCapacity: 5,
      leaseExpiresAt: new Date(NOW.getTime() + 60_000),
      leaseId: "trial-lease",
      nextAttemptAt: NOW,
    },
  });

  await runBindOrganizationStripeSeatsWorkflow(
    db,
    buildStripeSeatBinding({
      endsAt: OLD_END,
      organizationId,
      quantity: 1,
      startsAt: OLD_START,
    }),
    NOW,
  );

  expect(await readStripeSeatBinding(organizationId)).toMatchObject({
    appliedPaidCapacity: 1,
    appliedSeatPeriodKey: paidPeriodKey(OLD_START, OLD_END),
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    desiredSeatPeriodKey: paidPeriodKey(OLD_START, OLD_END),
    inFlightOperationId: null,
    leaseId: null,
  });
});

test("renewal replaces the old-period high-water with renewed capacity", async () => {
  const organizationId = crypto.randomUUID();
  const oldKey = paidPeriodKey(OLD_START, OLD_END);
  const binding = buildStripeSeatBinding({
    endsAt: NEW_END,
    organizationId,
    quantity: 1,
    startsAt: NEW_START,
  });
  await seedStripeSeatScenario({
    billing: {
      currentPeriodEndsAt: OLD_END,
      currentPeriodStartsAt: OLD_START,
      seatCount: 5,
      seatPeriodKey: oldKey,
      status: "active",
    },
    organizationId,
    seats: {
      appliedPaidCapacity: 5,
      appliedSeatPeriodKey: oldKey,
      billingPeriodEndsAt: OLD_END,
      billingPeriodStartsAt: OLD_START,
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 1,
      desiredRevision: 1,
      desiredSeatPeriodKey: oldKey,
      nextAttemptAt: NOW,
      priceId: binding.priceId,
      subscriptionId: binding.subscriptionId,
      subscriptionItemId: binding.subscriptionItemId,
    },
  });

  await runRecordStripeSeatRenewalWorkflow(
    db,
    { ...binding, invoiceId: "in_new_period" },
    NOW,
  );

  expect(await readStripeSeatBinding(organizationId)).toMatchObject({
    appliedPaidCapacity: 1,
    appliedSeatPeriodKey: paidPeriodKey(NEW_START, NEW_END),
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    desiredSeatPeriodKey: paidPeriodKey(NEW_START, NEW_END),
    lastInvoiceId: "in_new_period",
  });
});

test("a same-period invoice cannot erase paid capacity", async () => {
  const organizationId = crypto.randomUUID();
  const periodKey = paidPeriodKey(NEW_START, NEW_END);
  const binding = buildStripeSeatBinding({
    endsAt: NEW_END,
    organizationId,
    quantity: 1,
    startsAt: NEW_START,
  });
  await seedStripeSeatScenario({
    billing: {
      currentPeriodEndsAt: NEW_END,
      currentPeriodStartsAt: NEW_START,
      seatCount: 5,
      seatPeriodKey: periodKey,
      status: "active",
    },
    organizationId,
    seats: {
      appliedPaidCapacity: 5,
      appliedSeatPeriodKey: periodKey,
      billingPeriodEndsAt: NEW_END,
      billingPeriodStartsAt: NEW_START,
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 1,
      desiredRevision: 1,
      desiredSeatPeriodKey: periodKey,
      nextAttemptAt: NOW,
      observedQuantity: 1,
      priceId: binding.priceId,
      subscriptionId: binding.subscriptionId,
      subscriptionItemId: binding.subscriptionItemId,
    },
  });

  await runRecordStripeSeatRenewalWorkflow(
    db,
    { ...binding, invoiceId: "in_delayed_same_period" },
    NOW,
  );

  expect(await readStripeSeatBinding(organizationId)).toMatchObject({
    appliedPaidCapacity: 5,
    desiredPaidCapacity: 5,
    lastInvoiceId: "in_delayed_same_period",
  });
});

test("a newer replacement rejects a delayed predecessor invoice", async () => {
  const organizationId = crypto.randomUUID();
  const bindingA = buildStripeSeatBinding({
    endsAt: OLD_END,
    organizationId,
    quantity: 2,
    startsAt: OLD_START,
    subscriptionName: `${organizationId}_a`,
  });
  const bindingB = buildStripeSeatBinding({
    endsAt: NEW_END,
    organizationId,
    quantity: 2,
    startsAt: NEW_START,
    subscriptionName: `${organizationId}_b`,
  });
  await seedStripeSeatScenario({
    billing: {
      currentPeriodEndsAt: OLD_END,
      currentPeriodStartsAt: OLD_START,
      provider: "revenuecat",
      providerSubscriptionId: bindingA.subscriptionId,
      seatCount: 2,
      seatPeriodKey: paidPeriodKey(OLD_START, OLD_END),
      status: "active",
    },
    organizationId,
  });

  expect(
    await runBindOrganizationStripeSeatsWorkflow(db, bindingA, NOW),
  ).toEqual({ status: "accepted" });
  expect(
    await runBindOrganizationStripeSeatsWorkflow(db, bindingB, NOW),
  ).toEqual({ status: "accepted" });
  expect(
    await runRecordStripeSeatRenewalWorkflow(
      db,
      { ...bindingB, invoiceId: "in_b" },
      NOW,
    ),
  ).toEqual({ status: "accepted" });
  expect(
    await runRecordStripeSeatRenewalWorkflow(
      db,
      { ...bindingA, invoiceId: "in_stale_a" },
      NOW,
    ),
  ).toEqual({ status: "stale" });

  expect(await readStripeSeatBinding(organizationId)).toMatchObject({
    appliedSeatPeriodKey: paidPeriodKey(NEW_START, NEW_END),
    lastInvoiceId: "in_b",
    subscriptionId: bindingB.subscriptionId,
    subscriptionItemId: bindingB.subscriptionItemId,
  });
});

test("a concurrent renewal cannot stamp a successor binding", async () => {
  const organizationId = crypto.randomUUID();
  const bindingA = buildStripeSeatBinding({
    endsAt: OLD_END,
    organizationId,
    quantity: 2,
    startsAt: OLD_START,
    subscriptionName: `${organizationId}_race_a`,
  });
  const bindingB = buildStripeSeatBinding({
    endsAt: NEW_END,
    organizationId,
    quantity: 2,
    startsAt: NEW_START,
    subscriptionName: `${organizationId}_race_b`,
  });
  await seedStripeSeatScenario({
    billing: {
      currentPeriodEndsAt: OLD_END,
      currentPeriodStartsAt: OLD_START,
      provider: "revenuecat",
      providerSubscriptionId: bindingA.subscriptionId,
      seatCount: 2,
      seatPeriodKey: paidPeriodKey(OLD_START, OLD_END),
      status: "active",
    },
    organizationId,
  });
  await runBindOrganizationStripeSeatsWorkflow(db, bindingA, NOW);

  const start = Promise.withResolvers<void>();
  const renewal = (async () => {
    await start.promise;
    return runRecordStripeSeatRenewalWorkflow(
      db,
      { ...bindingA, invoiceId: "in_racing_a" },
      NOW,
    );
  })();
  const replacement = (async () => {
    await start.promise;
    return runBindOrganizationStripeSeatsWorkflow(db, bindingB, NOW);
  })();
  start.resolve();
  const [renewalOutcome, replacementOutcome] = await Promise.all([
    renewal,
    replacement,
  ]);

  expect(replacementOutcome).toEqual({ status: "accepted" });
  expect(["accepted", "stale"]).toContain(renewalOutcome.status);
  expect(await readStripeSeatBinding(organizationId)).toMatchObject({
    lastInvoiceId: null,
    subscriptionId: bindingB.subscriptionId,
    subscriptionItemId: bindingB.subscriptionItemId,
  });
});

test("provider item identity tie-breaks an equal-period replacement", async () => {
  const organizationId = crypto.randomUUID();
  const bindingA = buildStripeSeatBinding({
    endsAt: OLD_END,
    organizationId,
    quantity: 2,
    startsAt: OLD_START,
    subscriptionName: `${organizationId}_a`,
  });
  const bindingB = buildStripeSeatBinding({
    endsAt: OLD_END,
    organizationId,
    quantity: 2,
    startsAt: OLD_START,
    subscriptionName: `${organizationId}_b`,
  });
  const oldKey = paidPeriodKey(OLD_START, OLD_END);
  // Seed the predecessor as if it predated the provider-identity update.
  await seedStripeSeatScenario({
    billing: {
      currentPeriodEndsAt: OLD_END,
      currentPeriodStartsAt: OLD_START,
      provider: "revenuecat",
      providerSubscriptionId: bindingB.subscriptionItemId,
      seatCount: 2,
      seatPeriodKey: oldKey,
      status: "active",
    },
    organizationId,
    seats: {
      appliedPaidCapacity: 5,
      appliedSeatPeriodKey: oldKey,
      billingPeriodEndsAt: OLD_END,
      billingPeriodStartsAt: OLD_START,
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 5,
      desiredRevision: 1,
      desiredSeatPeriodKey: oldKey,
      nextAttemptAt: NOW,
      priceId: bindingA.priceId,
      subscriptionId: bindingA.subscriptionId,
      subscriptionItemId: bindingA.subscriptionItemId,
    },
  });

  expect(
    await runBindOrganizationStripeSeatsWorkflow(db, bindingB, NOW),
  ).toEqual({ status: "accepted" });
  expect(
    await runBindOrganizationStripeSeatsWorkflow(db, bindingA, NOW),
  ).toEqual({ status: "stale" });
  expect(await readStripeSeatBinding(organizationId)).toMatchObject({
    subscriptionId: bindingB.subscriptionId,
    subscriptionItemId: bindingB.subscriptionItemId,
  });
});

test.each([
  {
    desiredPaidCapacity: 1,
    desiredSeatPeriodKey: trialPeriodKey(),
    expectedCapacity: 5,
    name: "a delayed local period cannot roll provider seat state backward",
    priceId: "price_team_5",
    providerKey: paidPeriodKey(OLD_START, OLD_END),
  },
  {
    // Stripe renewed Team 5 into Solo; RevenueCat has not moved billing on, so
    // the roster still reports the previous period's five licensed seats.
    desiredPaidCapacity: 5,
    desiredSeatPeriodKey: paidPeriodKey(OLD_START, OLD_END),
    expectedCapacity: 1,
    name: "a roster write from the previous period never raises a renewed smaller plan",
    priceId: "price_sync",
    providerKey: paidPeriodKey(NEW_START, NEW_END),
  },
])(
  "$name",
  async ({
    desiredPaidCapacity,
    desiredSeatPeriodKey,
    expectedCapacity,
    priceId,
    providerKey,
  }) => {
    const organizationId = crypto.randomUUID();
    await seedStripeSeatScenario({
      organizationId,
      seats: {
        appliedPaidCapacity: expectedCapacity,
        appliedSeatPeriodKey: providerKey,
        desiredPaidCapacity: expectedCapacity,
        desiredRenewalQuantity: expectedCapacity,
        desiredRevision: 1,
        desiredSeatPeriodKey: providerKey,
        nextAttemptAt: NOW,
        priceId,
        subscriptionId: `sub_${organizationId}`,
        subscriptionItemId: `si_${organizationId}`,
      },
    });

    await requestOrganizationStripeSeatSync({
      desiredPaidCapacity,
      desiredSeatPeriodKey,
      executor: db,
      licensedSeatCount: 5,
      now: NOW,
      organizationId,
    });

    expect(await readStripeSeatBinding(organizationId)).toMatchObject({
      desiredPaidCapacity: expectedCapacity,
      desiredRenewalQuantity: expectedCapacity,
      desiredSeatPeriodKey: providerKey,
    });
  },
);

test("binding fails closed when Stripe omits its billing period", async () => {
  const organizationId = await seedStripeSeatScenario({
    billing: { status: "active" },
  });
  await expect(
    runBindOrganizationStripeSeatsWorkflow(db, {
      ...buildStripeSeatBinding({
        endsAt: OLD_END,
        organizationId,
        quantity: 2,
        startsAt: OLD_START,
      }),
      billingPeriodStartsAt: null,
    }),
  ).rejects.toThrow("Stripe subscription has an invalid billing period");
  expect(await readStripeSeatBinding(organizationId)).toBeUndefined();
});
