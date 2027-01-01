import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  createStripeSeatSyncFetch,
  insertStripeSeatSyncState,
  SEAT_SYNC_NOW as NOW,
  SEAT_SYNC_PERIOD_END as PROVIDER_PERIOD_END,
  SEAT_SYNC_PERIOD_START as PROVIDER_PERIOD_START,
  readStripeSeatSyncRow,
  type StripeSeatSyncRequest,
} from "../../../test/helpers/billing/stripeSeatSyncFixtures";
import { STRIPE_WEBHOOK_ENV as STRIPE_ENV } from "../../../test/helpers/billing/stripeWebhook";
import * as background from "../../diagnostics/reportBackgroundFailure";
import { getDefaultApiServiceRuntime } from "../runtime";
import { runStripeSeatSynchronization } from "./stripeSeatSync";

async function runOne(input: {
  readonly now?: Date;
  readonly organizationId: string;
  readonly postStatuses?: readonly number[];
  readonly providerPriceId?: string;
  readonly providerQuantity: number;
  readonly requests: StripeSeatSyncRequest[];
  readonly status?: string;
  readonly subscriptionItemId: string;
}) {
  return runStripeSeatSynchronization(
    getDefaultApiServiceRuntime(),
    { limit: 1, now: input.now ?? NOW },
    {
      stripe: {
        env: STRIPE_ENV,
        fetchImpl: createStripeSeatSyncFetch({
          organizationId: input.organizationId,
          ...(input.postStatuses ? { postStatuses: input.postStatuses } : {}),
          ...(input.providerPriceId ? { priceId: input.providerPriceId } : {}),
          quantity: input.providerQuantity,
          requests: input.requests,
          ...(input.status ? { status: input.status } : {}),
          subscriptionItemId: input.subscriptionItemId,
        }),
      },
    },
  );
}

async function seedAndRun(input: {
  readonly appliedPaidCapacity: number;
  readonly desiredPaidCapacity: number;
  readonly desiredRenewalQuantity: number;
  readonly postStatuses?: readonly number[];
  readonly providerPriceId?: string;
  readonly providerQuantity: number;
  readonly status?: string;
}) {
  const state = await insertStripeSeatSyncState({
    appliedPaidCapacity: input.appliedPaidCapacity,
    desiredPaidCapacity: input.desiredPaidCapacity,
    desiredRenewalQuantity: input.desiredRenewalQuantity,
  });
  const requests: StripeSeatSyncRequest[] = [];
  const summary = await runOne({
    ...state,
    ...(input.postStatuses ? { postStatuses: input.postStatuses } : {}),
    ...(input.providerPriceId
      ? { providerPriceId: input.providerPriceId }
      : {}),
    providerQuantity: input.providerQuantity,
    requests,
    ...(input.status ? { status: input.status } : {}),
  });
  return { requests, state, summary };
}

test("removal lowers renewal quantity without creating a credit", async () => {
  const { requests, summary } = await seedAndRun({
    appliedPaidCapacity: 5,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 1,
    providerQuantity: 5,
  });
  expect(summary).toEqual({ attempted: 1, failed: 0, synced: 1 });
  expect(requests.map((request) => request.body)).toEqual([
    "price=price_sync&quantity=1&proration_behavior=none",
  ]);
});

test("a replacement restores already-paid capacity without proration", async () => {
  const { requests } = await seedAndRun({
    appliedPaidCapacity: 5,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
    providerQuantity: 1,
  });
  expect(requests.map((request) => request.body)).toEqual([
    "price=price_team_5&quantity=1&proration_behavior=none",
  ]);
});

test("growth restores the paid baseline before prorating only new capacity", async () => {
  const { requests, state } = await seedAndRun({
    appliedPaidCapacity: 1,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
    providerQuantity: 1,
  });
  expect(requests.map((request) => request.body)).toEqual([
    "price=price_team_5&quantity=1&proration_behavior=create_prorations",
  ]);
  expect(await readStripeSeatSyncRow(state.organizationId)).toMatchObject({
    appliedPaidCapacity: 5,
    appliedRevision: 1,
    inFlightOperationId: null,
    observedQuantity: 5,
  });
});

test("a failed capacity update retries with the sticky idempotency key", async () => {
  // The failure is counted into `failed` and dropped, so it never reaches the
  // worker's phase catch; without a report the exit status is its only trace.
  const report = spyOn(background, "reportBackgroundFailure");
  const {
    requests: firstRequests,
    state,
    summary,
  } = await seedAndRun({
    appliedPaidCapacity: 1,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
    postStatuses: [500],
    providerQuantity: 1,
  });
  expect(summary).toEqual({ attempted: 1, failed: 1, synced: 0 });
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  report.mockRestore();
  const firstCapacityKey = firstRequests[0]?.idempotencyKey;
  const failedState = await readStripeSeatSyncRow(state.organizationId);
  expect(failedState?.inFlightOperationId).not.toBeNull();

  const retryRequests: StripeSeatSyncRequest[] = [];
  await runOne({
    ...state,
    now: failedState?.nextAttemptAt ?? NOW,
    providerQuantity: 1,
    requests: retryRequests,
  });
  expect(retryRequests[0]?.idempotencyKey).toBe(firstCapacityKey);
  expect(await readStripeSeatSyncRow(state.organizationId)).toMatchObject({
    appliedPaidCapacity: 5,
    attemptCount: 0,
    inFlightOperationId: null,
    observedQuantity: 5,
  });
});

async function seedSeatSyncStateWithPatch(
  seed: Parameters<typeof insertStripeSeatSyncState>[0],
  patch: Partial<typeof organizationBillingStripeSeats.$inferInsert>,
) {
  const state = await insertStripeSeatSyncState(seed);
  await db
    .update(organizationBillingStripeSeats)
    .set(patch)
    .where(
      eq(organizationBillingStripeSeats.organizationId, state.organizationId),
    );
  return state;
}

test("a sticky target never lets newer capacity bypass proration", async () => {
  const state = await seedSeatSyncStateWithPatch(
    {
      appliedPaidCapacity: 1,
      desiredPaidCapacity: 10,
      desiredRenewalQuantity: 10,
    },
    {
      inFlightOperationId: "seat-operation-5",
      inFlightTargetCapacity: 5,
    },
  );

  const firstRequests: StripeSeatSyncRequest[] = [];
  await runOne({ ...state, providerQuantity: 1, requests: firstRequests });
  expect(firstRequests.map((request) => request.body)).toEqual([
    "price=price_team_5&quantity=1&proration_behavior=create_prorations",
  ]);

  const secondRequests: StripeSeatSyncRequest[] = [];
  await runOne({ ...state, providerQuantity: 5, requests: secondRequests });
  expect(secondRequests.map((request) => request.body)).toEqual([
    "price=price_team_10&quantity=1&proration_behavior=create_prorations",
  ]);
});

test("past-due subscriptions retry without creating seat prorations", async () => {
  const { requests, state, summary } = await seedAndRun({
    appliedPaidCapacity: 1,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
    providerQuantity: 1,
    status: "past_due",
  });

  expect(summary).toEqual({ attempted: 1, failed: 1, synced: 0 });
  expect(requests).toEqual([]);
  expect(await readStripeSeatSyncRow(state.organizationId)).toMatchObject({
    attemptCount: 1,
    lastError:
      "Stripe subscription status past_due cannot accept seat prorations",
  });
});

test("a rotated provider Price alerts while the worker backs off", async () => {
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);

  try {
    const { state, summary } = await seedAndRun({
      appliedPaidCapacity: 1,
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 5,
      providerPriceId: "price_rotated",
      providerQuantity: 1,
    });
    expect(summary).toEqual({ attempted: 1, failed: 1, synced: 0 });
    expect(errorSpy).toHaveBeenCalledWith(
      `Stripe seat sync for organization ${state.organizationId} requires attention: Stripe subscription has no valid organization seat item`,
    );
  } finally {
    errorSpy.mockRestore();
  }
});

test("paid capacity above ten fails without changing provider or paid state", async () => {
  const errorSpy = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const { requests, state, summary } = await seedAndRun({
      appliedPaidCapacity: 20,
      desiredPaidCapacity: 10,
      desiredRenewalQuantity: 10,
      providerQuantity: 10,
    });

    expect(summary).toEqual({ attempted: 1, failed: 1, synced: 0 });
    expect(requests).toEqual([]);
    expect(
      (await readStripeSeatSyncRow(state.organizationId))?.appliedPaidCapacity,
    ).toBe(20);
    expect(errorSpy).toHaveBeenCalledWith(
      `Stripe seat sync for organization ${state.organizationId} requires attention: Stripe seat quantity exceeds the available tiers`,
    );
  } finally {
    errorSpy.mockRestore();
  }
});

test("a provider period rollover rebinds before any Stripe update", async () => {
  const state = await seedSeatSyncStateWithPatch(
    {
      appliedPaidCapacity: 1,
      desiredPaidCapacity: 5,
      desiredRenewalQuantity: 5,
    },
    {
      billingPeriodEndsAt: new Date("2026-07-01T00:00:00.000Z"),
      billingPeriodStartsAt: new Date("2026-06-01T00:00:00.000Z"),
    },
  );
  const requests: StripeSeatSyncRequest[] = [];

  expect(await runOne({ ...state, providerQuantity: 1, requests })).toEqual({
    attempted: 1,
    failed: 0,
    synced: 0,
  });
  expect(requests).toEqual([]);
  expect(await readStripeSeatSyncRow(state.organizationId)).toMatchObject({
    billingPeriodEndsAt: PROVIDER_PERIOD_END,
    billingPeriodStartsAt: PROVIDER_PERIOD_START,
    inFlightOperationId: null,
    lastError: null,
    leaseId: null,
  });

  // A larger renewal plan is never paid capacity: only a paid upgrade
  // (services/billing/stripePlanChange.ts) raises the Price mid-period.
  const retryRequests: StripeSeatSyncRequest[] = [];
  expect(
    await runOne({
      ...state,
      providerQuantity: 1,
      requests: retryRequests,
    }),
  ).toEqual({ attempted: 1, failed: 0, synced: 1 });
  expect(retryRequests.some((request) => request.body.includes("price="))).toBe(
    false,
  );
  const renewed = await readStripeSeatSyncRow(state.organizationId);
  expect(renewed).toMatchObject({
    appliedPaidCapacity: 1,
    priceId: "price_sync",
  });
  expect(renewed?.nextAttemptAt?.getTime()).toBeGreaterThan(NOW.getTime());
});

test("disabled billing rows cannot be claimed for Stripe updates", async () => {
  const state = await insertStripeSeatSyncState({
    appliedPaidCapacity: 1,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
  });
  await db
    .update(organizationBilling)
    .set({ status: "disabled" })
    .where(eq(organizationBilling.organizationId, state.organizationId));
  const requests: StripeSeatSyncRequest[] = [];

  expect(await runOne({ ...state, providerQuantity: 1, requests })).toEqual({
    attempted: 0,
    failed: 0,
    synced: 0,
  });
  expect(requests).toEqual([]);
});
