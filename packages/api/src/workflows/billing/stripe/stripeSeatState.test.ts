import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { readStripeSeatRow } from "../../../../test/helpers/billing/stripeInvoiceAuditFixtures";
import {
  buildStripeSeatBinding,
  seedStripeSeatScenario,
} from "../../../../test/helpers/billing/stripeWorkflowFixtures";
import { organizationSeatPeriodKey } from "../../../billing/organizationBilling";
import {
  requestOrganizationStripeSeatSync,
  runBindOrganizationStripeSeatsWorkflow,
  runRecordStripeSeatRenewalWorkflow,
} from "./stripeSeatState";

const TRIAL_END = new Date("2026-07-20T00:00:00.000Z");
const OLD_PERIOD = {
  endsAt: new Date("2026-08-01T00:00:00.000Z"),
  startsAt: new Date("2026-07-01T00:00:00.000Z"),
};
const NEW_PERIOD = {
  endsAt: new Date("2026-09-01T00:00:00.000Z"),
  startsAt: OLD_PERIOD.endsAt,
};
const NOW = new Date("2026-08-01T00:00:01.000Z");

function trialPeriodKey(): string {
  return organizationSeatPeriodKey({
    currentPeriodEndsAt: null,
    currentPeriodStartsAt: null,
    status: "trialing",
    trialEndsAt: TRIAL_END,
  });
}

type Period = typeof OLD_PERIOD;

function paidPeriodKey(period: Period): string {
  return organizationSeatPeriodKey({
    currentPeriodEndsAt: period.endsAt,
    currentPeriodStartsAt: period.startsAt,
    status: "active",
    trialEndsAt: null,
  });
}

function activeBilling(period: Period, seatCount: number) {
  return {
    currentPeriodEndsAt: period.endsAt,
    currentPeriodStartsAt: period.startsAt,
    seatCount,
    seatPeriodKey: paidPeriodKey(period),
    status: "active" as const,
  };
}

/** Five paid seats that `binding`'s subscription bought for `period`. */
function fiveBoundSeats(
  period: Period,
  binding: ReturnType<typeof buildStripeSeatBinding>,
  desiredRenewalQuantity: number,
) {
  return {
    appliedPaidCapacity: 5,
    appliedSeatPeriodKey: paidPeriodKey(period),
    billingPeriodEndsAt: period.endsAt,
    billingPeriodStartsAt: period.startsAt,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity,
    desiredRevision: 1,
    desiredSeatPeriodKey: paidPeriodKey(period),
    nextAttemptAt: NOW,
    priceId: binding.priceId,
    subscriptionId: binding.subscriptionId,
    subscriptionItemId: binding.subscriptionItemId,
  };
}

/** Two subscriptions of one organization, B replacing A for `periodB`. */
function buildReplacement(periodB: Period) {
  const organizationId = crypto.randomUUID();
  const binding = (name: string, period: Period) =>
    buildStripeSeatBinding({
      ...period,
      organizationId,
      quantity: 2,
      subscriptionName: `${organizationId}_${name}`,
    });
  return {
    bindingA: binding("a", OLD_PERIOD),
    bindingB: binding("b", periodB),
    organizationId,
  };
}

/** A next-period replacement whose organization RevenueCat still bills for A. */
async function seedNextPeriodReplacement() {
  const replacement = buildReplacement(NEW_PERIOD);
  await seedStripeSeatScenario({
    billing: {
      ...activeBilling(OLD_PERIOD, 2),
      provider: "revenuecat",
      providerSubscriptionId: replacement.bindingA.subscriptionId,
    },
    organizationId: replacement.organizationId,
  });
  return replacement;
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
      ...OLD_PERIOD,
      organizationId,
      quantity: 1,
    }),
    NOW,
  );

  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    appliedPaidCapacity: 1,
    appliedSeatPeriodKey: paidPeriodKey(OLD_PERIOD),
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    desiredSeatPeriodKey: paidPeriodKey(OLD_PERIOD),
    inFlightOperationId: null,
    leaseId: null,
  });
});

test("renewal replaces the old-period high-water with renewed capacity", async () => {
  const organizationId = crypto.randomUUID();
  const binding = buildStripeSeatBinding({
    ...NEW_PERIOD,
    organizationId,
    quantity: 1,
  });
  await seedStripeSeatScenario({
    billing: activeBilling(OLD_PERIOD, 5),
    organizationId,
    seats: fiveBoundSeats(OLD_PERIOD, binding, 1),
  });

  await runRecordStripeSeatRenewalWorkflow(
    db,
    { ...binding, invoiceId: "in_new_period" },
    NOW,
  );

  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    appliedPaidCapacity: 1,
    appliedSeatPeriodKey: paidPeriodKey(NEW_PERIOD),
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    desiredSeatPeriodKey: paidPeriodKey(NEW_PERIOD),
    lastInvoiceId: "in_new_period",
  });
});

test("a same-period invoice cannot erase paid capacity", async () => {
  const organizationId = crypto.randomUUID();
  const binding = buildStripeSeatBinding({
    ...NEW_PERIOD,
    organizationId,
    quantity: 1,
  });
  await seedStripeSeatScenario({
    billing: activeBilling(NEW_PERIOD, 5),
    organizationId,
    seats: { ...fiveBoundSeats(NEW_PERIOD, binding, 1), observedQuantity: 1 },
  });

  await runRecordStripeSeatRenewalWorkflow(
    db,
    { ...binding, invoiceId: "in_delayed_same_period" },
    NOW,
  );

  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    appliedPaidCapacity: 5,
    desiredPaidCapacity: 5,
    lastInvoiceId: "in_delayed_same_period",
  });
});

test("a newer replacement rejects a delayed predecessor invoice", async () => {
  const { bindingA, bindingB, organizationId } =
    await seedNextPeriodReplacement();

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

  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    appliedSeatPeriodKey: paidPeriodKey(NEW_PERIOD),
    lastInvoiceId: "in_b",
    subscriptionId: bindingB.subscriptionId,
    subscriptionItemId: bindingB.subscriptionItemId,
  });
});

test("a concurrent renewal cannot stamp a successor binding", async () => {
  const { bindingA, bindingB, organizationId } =
    await seedNextPeriodReplacement();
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
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
    lastInvoiceId: null,
    subscriptionId: bindingB.subscriptionId,
    subscriptionItemId: bindingB.subscriptionItemId,
  });
});

test("provider item identity tie-breaks an equal-period replacement", async () => {
  const { bindingA, bindingB, organizationId } = buildReplacement(OLD_PERIOD);
  // Seed the predecessor as if it predated the provider-identity update.
  await seedStripeSeatScenario({
    billing: {
      ...activeBilling(OLD_PERIOD, 2),
      provider: "revenuecat",
      providerSubscriptionId: bindingB.subscriptionItemId,
    },
    organizationId,
    seats: fiveBoundSeats(OLD_PERIOD, bindingA, 5),
  });

  expect(
    await runBindOrganizationStripeSeatsWorkflow(db, bindingB, NOW),
  ).toEqual({ status: "accepted" });
  expect(
    await runBindOrganizationStripeSeatsWorkflow(db, bindingA, NOW),
  ).toEqual({ status: "stale" });
  expect(await readStripeSeatRow(organizationId)).toMatchObject({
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
    providerKey: paidPeriodKey(OLD_PERIOD),
  },
  {
    // Stripe renewed Team 5 into Solo; RevenueCat has not moved billing on, so
    // the roster still reports the previous period's five licensed seats.
    desiredPaidCapacity: 5,
    desiredSeatPeriodKey: paidPeriodKey(OLD_PERIOD),
    expectedCapacity: 1,
    name: "a roster write from the previous period never raises a renewed smaller plan",
    priceId: "price_sync",
    providerKey: paidPeriodKey(NEW_PERIOD),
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

    expect(await readStripeSeatRow(organizationId)).toMatchObject({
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
        ...OLD_PERIOD,
        organizationId,
        quantity: 2,
      }),
      billingPeriodStartsAt: null,
    }),
  ).rejects.toThrow("Stripe subscription has an invalid billing period");
  expect(await readStripeSeatRow(organizationId)).toBeUndefined();
});
