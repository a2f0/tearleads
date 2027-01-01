import { expect, spyOn, test } from "bun:test";
import { type ApiDatabase, db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  createStripeSeatSyncFetch,
  SEAT_SYNC_NOW as NOW,
  readStripeSeatSyncRow,
  registerTrialOrganization,
  seedRegisteredStripeSeatOrg,
} from "../../../test/helpers/billing/stripeSeatSyncFixtures";
import { STRIPE_WEBHOOK_ENV as STRIPE_ENV } from "../../../test/helpers/billing/stripeWebhook";
import { createServiceTestRuntime } from "../../../test/helpers/serviceRuntime";
import { runExpireOrganizationTrialsWorkflow } from "../../workflows/billing/organizationTrialLifecycle";
import {
  claimOrganizationStripeSeatSync,
  failOrganizationStripeSeatSync,
} from "../../workflows/billing/stripe/stripeSeatSyncClaim";
import { loadRootOpsHealthReport } from "../../workflows/root/opsHealth";
import { loadRootOrganizationDetail } from "../../workflows/root/organizationDetail";
import { runStripeSeatSynchronization } from "./stripeSeatSync";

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

function seedActiveSeatOrg(capacity: number) {
  return seedRegisteredStripeSeatOrg({
    appliedPaidCapacity: 1,
    desiredPaidCapacity: capacity,
    desiredRenewalQuantity: capacity,
    desiredRevision: 1,
    nextAttemptAt: NOW,
    periodKey: "period-1",
    trialEndsAt: null,
  });
}

function runPrivacySeatSync(
  state: {
    readonly organizationId: string;
    readonly subscriptionItemId: string;
  },
  status: string,
  runtime = createServiceTestRuntime(),
) {
  return runStripeSeatSynchronization(
    runtime,
    { limit: 1, now: NOW },
    {
      stripe: {
        env: STRIPE_ENV,
        fetchImpl: createStripeSeatSyncFetch({
          organizationId: state.organizationId,
          priceId: "price_sync",
          status,
          subscriptionItemId: state.subscriptionItemId,
        }),
      },
    },
  );
}

test("stripe seat sync classifies unexpected failures without storing secrets in DB or root views", async () => {
  const dbSecret = "postgres://app:seat-sync-db-secret@db.internal:5432/prod";
  const stripeSecret = "sk_live_seeded_seat_sync_key";
  const state = await seedActiveSeatOrg(1);
  try {
    const failingDb = proxyDbFailingTransaction(
      2,
      dbErrorWithCode(
        `deadlock on ${dbSecret} while syncing ${stripeSecret}`,
        "40P01",
      ),
    );
    const runtime = { ...createServiceTestRuntime(), db: failingDb };

    expect(await runPrivacySeatSync(state, "active", runtime)).toEqual({
      attempted: 1,
      failed: 1,
      synced: 0,
    });

    const expectedError =
      "API Stripe seat synchronization failed: database deadlock (40P01)";
    const saved = await readStripeSeatSyncRow(state.organizationId);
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
  const state = await seedActiveSeatOrg(5);
  try {
    expect(
      await runPrivacySeatSync(state, `unexpected_${statusSecret}`),
    ).toEqual({ attempted: 1, failed: 1, synced: 0 });

    const saved = await readStripeSeatSyncRow(state.organizationId);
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
  const state = await seedActiveSeatOrg(1);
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

    const saved = await readStripeSeatSyncRow(state.organizationId);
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
  const {
    expiredAt: now,
    organizationId,
    trialEndsAt,
  } = await registerTrialOrganization();
  expect(trialEndsAt).toBeInstanceOf(Date);
  try {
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
