import { expect, spyOn, test } from "bun:test";
import { type ApiDatabase, db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { runExpireOrganizationTrialsWorkflow } from "../../workflows/billing/organizationTrialLifecycle";
import {
  claimOrganizationStripeSeatSync,
  failOrganizationStripeSeatSync,
} from "../../workflows/billing/stripe/stripeSeatSyncClaim";
import { loadRootOpsHealthReport } from "../../workflows/root/opsHealth";
import { loadRootOrganizationDetail } from "../../workflows/root/organizationDetail";
import { runStripeSeatSynchronization } from "./stripeSeatSync";

const NOW = new Date("2026-07-15T00:00:00.000Z");
const PERIOD_START = new Date(1_783_036_800 * 1000);
const PERIOD_END = new Date(1_785_715_200 * 1000);
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_123",
  STRIPE_SYNC_SOLO_PRICE_ID: "price_sync",
  STRIPE_SYNC_TEAM_5_PRICE_ID: "price_team_5",
  STRIPE_SYNC_TEAM_10_PRICE_ID: "price_team_10",
};

async function cleanupBillingRows(organizationId: string): Promise<void> {
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db
    .delete(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
}

function dbErrorWithCode(message: string, code: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function proxyDbFailingTransaction(
  failOnCall: number,
  error: Error,
): ApiDatabase {
  let calls = 0;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return (...args: Parameters<ApiDatabase["transaction"]>) => {
          calls += 1;
          if (calls === failOnCall) {
            return Promise.reject(error);
          }
          return target.transaction(...args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function seedActiveSeatOrg(input: {
  readonly appliedPaidCapacity: number;
  readonly desiredPaidCapacity: number;
  readonly desiredRenewalQuantity: number;
  readonly now: Date;
}) {
  const organizationId = await registerAndAuthenticateWithOrganization(
    createTestUser(),
  );
  const subscriptionId = `sub_${organizationId}`;
  const subscriptionItemId = `si_${organizationId}`;
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: PERIOD_END,
      currentPeriodStartsAt: PERIOD_START,
      seatCount: input.desiredPaidCapacity,
      seatPeriodKey: "period-1",
      status: "active",
      trialEndsAt: null,
    })
    .where(eq(organizationBilling.organizationId, organizationId));
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    appliedPaidCapacity: input.appliedPaidCapacity,
    appliedSeatPeriodKey: "period-1",
    billingPeriodEndsAt: PERIOD_END,
    billingPeriodStartsAt: PERIOD_START,
    desiredPaidCapacity: input.desiredPaidCapacity,
    desiredRenewalQuantity: input.desiredRenewalQuantity,
    desiredRevision: 1,
    desiredSeatPeriodKey: "period-1",
    nextAttemptAt: input.now,
    organizationId,
    priceId: "price_sync",
    subscriptionId,
    subscriptionItemId,
  });
  return { organizationId, subscriptionId, subscriptionItemId };
}

function stripeStatusFetch(input: {
  readonly organizationId: string;
  readonly status: string;
  readonly subscriptionItemId: string;
}): typeof fetch {
  return (async (_request: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET") {
      return new Response(
        JSON.stringify({
          id: "sub_test",
          status: input.status,
          current_period_start: 1_783_036_800,
          current_period_end: 1_785_715_200,
          metadata: { orgId: input.organizationId, userId: "user-1" },
          items: {
            data: [
              {
                id: input.subscriptionItemId,
                quantity: 1,
                price: { id: "price_sync" },
              },
            ],
          },
        }),
      );
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
}

test("stripe seat sync classifies unexpected failures without storing secrets in DB or root views", async () => {
  const dbSecret = "postgres://app:seat-sync-db-secret@db.internal:5432/prod";
  const stripeSecret = "sk_live_seeded_seat_sync_key";
  const state = await seedActiveSeatOrg({
    appliedPaidCapacity: 1,
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    now: NOW,
  });
  try {
    const failingDb = proxyDbFailingTransaction(
      2,
      dbErrorWithCode(
        `deadlock on ${dbSecret} while syncing ${stripeSecret}`,
        "40P01",
      ),
    );
    const runtime = { ...createServiceTestRuntime(), db: failingDb };

    const summary = await runStripeSeatSynchronization(
      runtime,
      { limit: 1, now: NOW },
      {
        stripe: {
          env: STRIPE_ENV,
          fetchImpl: stripeStatusFetch({
            organizationId: state.organizationId,
            status: "active",
            subscriptionItemId: state.subscriptionItemId,
          }),
        },
      },
    );
    expect(summary).toEqual({ attempted: 1, failed: 1, synced: 0 });

    const expectedError =
      "API Stripe seat synchronization failed: database deadlock (40P01)";
    const [saved] = await db
      .select({ lastError: organizationBillingStripeSeats.lastError })
      .from(organizationBillingStripeSeats)
      .where(
        eq(organizationBillingStripeSeats.organizationId, state.organizationId),
      );
    expect(saved?.lastError).toBe(expectedError);
    expect(saved?.lastError).not.toContain(dbSecret);
    expect(saved?.lastError).not.toContain(stripeSecret);

    const health = await loadRootOpsHealthReport(db, NOW);
    const healthRow = health.seatSync.rows.find(
      (row) => row.organizationId === state.organizationId,
    );
    expect(healthRow?.lastError).toBe(expectedError);
    expect(JSON.stringify(health)).not.toContain(dbSecret);
    expect(JSON.stringify(health)).not.toContain(stripeSecret);

    const detail = await loadRootOrganizationDetail(db, state.organizationId);
    expect(detail?.stripe?.lastError).toBe(expectedError);
    expect(JSON.stringify(detail)).not.toContain(dbSecret);
    expect(JSON.stringify(detail)).not.toContain(stripeSecret);
  } finally {
    await cleanupBillingRows(state.organizationId);
  }
});

test("stripe seat sync allowlists subscription statuses before persisting lastError", async () => {
  const statusSecret = "sk_live_seeded_status_secret";
  const state = await seedActiveSeatOrg({
    appliedPaidCapacity: 1,
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
    now: NOW,
  });
  try {
    const summary = await runStripeSeatSynchronization(
      createServiceTestRuntime(),
      { limit: 1, now: NOW },
      {
        stripe: {
          env: STRIPE_ENV,
          fetchImpl: stripeStatusFetch({
            organizationId: state.organizationId,
            status: `unexpected_${statusSecret}`,
            subscriptionItemId: state.subscriptionItemId,
          }),
        },
      },
    );
    expect(summary).toEqual({ attempted: 1, failed: 1, synced: 0 });

    const [saved] = await db
      .select({ lastError: organizationBillingStripeSeats.lastError })
      .from(organizationBillingStripeSeats)
      .where(
        eq(organizationBillingStripeSeats.organizationId, state.organizationId),
      );
    expect(saved?.lastError).toBe(
      "Stripe subscription status unknown cannot accept seat prorations",
    );
    expect(saved?.lastError).not.toContain(statusSecret);
  } finally {
    await cleanupBillingRows(state.organizationId);
  }
});

test("failOrganizationStripeSeatSync redacts configured Worker secrets as defense in depth", async () => {
  const secretKeyEnv = "STRIPE_SECRET_KEY";
  const secret = "sk_live_direct_fail_defense_secret";
  const previous = process.env[secretKeyEnv];
  const state = await seedActiveSeatOrg({
    appliedPaidCapacity: 1,
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
    now: NOW,
  });
  process.env[secretKeyEnv] = secret;
  try {
    const claim = await claimOrganizationStripeSeatSync(db, NOW);
    expect(claim?.organizationId).toBe(state.organizationId);
    if (!claim) return;

    await failOrganizationStripeSeatSync({
      claim,
      error: `provider rejected key ${secret}`,
      executor: db,
      now: NOW,
    });

    const [saved] = await db
      .select({ lastError: organizationBillingStripeSeats.lastError })
      .from(organizationBillingStripeSeats)
      .where(
        eq(organizationBillingStripeSeats.organizationId, state.organizationId),
      );
    expect(saved?.lastError).toBe("provider rejected key [redacted]");
    expect(saved?.lastError).not.toContain(secret);
  } finally {
    if (previous === undefined) {
      delete process.env[secretKeyEnv];
    } else {
      process.env[secretKeyEnv] = previous;
    }
    await cleanupBillingRows(state.organizationId);
  }
});

test("trial expiry classifies unexpected failures without storing secrets in DB or root ops health", async () => {
  const organizationId = await registerAndAuthenticateWithOrganization(
    createTestUser(),
  );
  try {
    const [trial] = await db
      .select({ trialEndsAt: organizationBilling.trialEndsAt })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, organizationId));
    expect(trial?.trialEndsAt).toBeInstanceOf(Date);
    if (!trial?.trialEndsAt) return;
    const now = new Date(trial.trialEndsAt.getTime() + 1);
    const dbSecret =
      "postgres://app:trial-expiry-secret-99@db.internal:5432/db";
    const failingDb = proxyDbFailingTransaction(
      1,
      dbErrorWithCode(`deadlock connecting to ${dbSecret}`, "40P01"),
    );
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const summary = await runExpireOrganizationTrialsWorkflow(failingDb, {
        now,
        organizationIds: [organizationId],
      });
      expect(summary).toEqual({
        attentionRequired: 0,
        examined: 1,
        expired: 0,
        failed: 1,
      });
    } finally {
      errorSpy.mockRestore();
    }

    const [saved] = await db
      .select({ lastError: organizationBilling.trialExpiryLastError })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, organizationId));
    expect(saved?.lastError).toBe(
      "API free-trial expiry failed: database deadlock (40P01)",
    );
    expect(saved?.lastError).not.toContain(dbSecret);

    const health = await loadRootOpsHealthReport(db, now);
    const healthRow = health.trialExpiry.rows.find(
      (row) => row.organizationId === organizationId,
    );
    expect(healthRow?.lastError).toBe(
      "API free-trial expiry failed: database deadlock (40P01)",
    );
    expect(JSON.stringify(health)).not.toContain(dbSecret);
  } finally {
    await cleanupBillingRows(organizationId);
  }
});
