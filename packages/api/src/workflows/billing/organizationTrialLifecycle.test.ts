import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingLifecycleEvents,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
} from "@tearleads/api-shared/schema";
import { asc, eq, inArray } from "drizzle-orm";
import {
  expectOkBillingHistory,
  registerBillingOrg,
  requestBillingRoute,
  updateOrganizationBillingRow,
} from "../../../test/helpers/billing/billingRouteFixtures";
import { withMutedConsoleError } from "../../../test/helpers/billing/revenuecatWebhook";
import { readOrganizationBillingColumns } from "../../../test/helpers/billing/revenuecatWorkflowFixtures";
import { readProvisionedTrialEndsAt } from "../../../test/helpers/billing/stripeWorkflowFixtures";
import {
  LAPSED_BILLING_PURGE_GRACE_MS,
  organizationCanSync,
} from "../../billing/organizationBilling";
import * as background from "../../diagnostics/reportBackgroundFailure";
import { routeApp } from "../../routeApp";
import {
  runExpireOrganizationTrialsWorkflow,
  runExpireOrganizationTrialWorkflow,
} from "./organizationTrialLifecycle";

function readLifecycleEvents(organizationId: string) {
  return db
    .select()
    .from(organizationBillingLifecycleEvents)
    .where(
      eq(organizationBillingLifecycleEvents.organizationId, organizationId),
    )
    .orderBy(asc(organizationBillingLifecycleEvents.occurredAt));
}

function readSeatEvents(organizationId: string) {
  const {
    billingPeriodEndsAt,
    billingPeriodStartsAt,
    eventType,
    licensedSeatCount,
    quantityDelta,
    sourcePrincipalId,
    sourcePrincipalType,
  } = organizationBillingSeatEvents;
  return db
    .select({
      billingPeriodEndsAt,
      billingPeriodStartsAt,
      eventType,
      licensedSeatCount,
      quantityDelta,
      sourcePrincipalId,
      sourcePrincipalType,
    })
    .from(organizationBillingSeatEvents)
    .where(eq(organizationBillingSeatEvents.organizationId, organizationId));
}

function clearLifecycleEvents(organizationId: string) {
  return db
    .delete(organizationBillingLifecycleEvents)
    .where(
      eq(organizationBillingLifecycleEvents.organizationId, organizationId),
    );
}

test("trial inception and expiration remain durable user-facing lifecycle events", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  const trialEndsAt = await readProvisionedTrialEndsAt(organizationId);
  const sweepAt = new Date(trialEndsAt.getTime() + 1);

  expect(
    await runExpireOrganizationTrialWorkflow(db, organizationId, sweepAt),
  ).toBe(true);
  expect(
    await runExpireOrganizationTrialWorkflow(db, organizationId, sweepAt),
  ).toBe(false);

  const billing = await readOrganizationBillingColumns(organizationId);
  if (!billing) throw new Error("expected billing row");
  expect(billing).toMatchObject({
    disabledAt: trialEndsAt,
    seatCount: 0,
    seatPeriodKey: null,
    status: "disabled",
    trialEndsAt: null,
    trialExpiryAttemptCount: 0,
    trialExpiryLastError: null,
    trialExpiryNextAttemptAt: null,
  });
  expect(billing.purgeAfter).toEqual(
    new Date(trialEndsAt.getTime() + LAPSED_BILLING_PURGE_GRACE_MS),
  );

  const lifecycle = await readLifecycleEvents(organizationId);
  expect(lifecycle).toHaveLength(2);
  expect(lifecycle[0]).toMatchObject({
    activeSeatCount: 1,
    eventType: "free_trial_initialized",
    licensedSeatCount: 10,
    quantityDelta: 10,
  });
  expect(lifecycle[1]).toMatchObject({
    activeSeatCount: 0,
    eventType: "free_trial_expired",
    licensedSeatCount: 0,
    occurredAt: trialEndsAt,
    periodEndsAt: trialEndsAt,
    quantityDelta: -10,
  });
  expect(lifecycle[1]?.periodStartsAt).toEqual(lifecycle[0]?.periodStartsAt);
  expect(lifecycle[1]?.sourceId).toBe(lifecycle[0]?.sourceId);

  const seatEvents = await readSeatEvents(organizationId);
  const capacityReset = seatEvents.find(
    (event) => event.eventType === "licensed_seat_count_reset",
  );
  expect(capacityReset).toMatchObject({
    eventType: "licensed_seat_count_reset",
    licensedSeatCount: 0,
    quantityDelta: -10,
  });
  const releasedSeatEvent = seatEvents.find(
    (event) => event.eventType === "seat_released",
  );
  expect(releasedSeatEvent).toMatchObject({
    billingPeriodEndsAt: trialEndsAt,
    billingPeriodStartsAt: lifecycle[0]?.periodStartsAt,
    eventType: "seat_released",
    licensedSeatCount: 0,
    quantityDelta: 0,
  });

  const assignments = await db
    .select({ releasedAt: organizationBillingSeatAssignments.releasedAt })
    .from(organizationBillingSeatAssignments)
    .where(
      eq(organizationBillingSeatAssignments.organizationId, organizationId),
    );
  expect(assignments).toHaveLength(1);
  expect(assignments[0]?.releasedAt).toEqual(trialEndsAt);

  const history = await expectOkBillingHistory(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing/history`,
      { user: admin },
    ),
  );
  expect(history.entries.map((entry) => entry.eventType).sort()).toEqual([
    "free_trial_expired",
    "free_trial_initialized",
  ]);
  const initializedHistory = history.entries.find(
    (entry) => entry.eventType === "free_trial_initialized",
  );
  expect(initializedHistory).toMatchObject({
    activeSeatCount: 1,
    category: "lifecycle",
    provider: "internal",
    seatCount: 10,
    seatDelta: 10,
  });

  const assignmentEvent = seatEvents.find(
    (event) => event.eventType === "seat_assigned",
  );
  expect(assignmentEvent).toMatchObject({
    sourcePrincipalType: "group",
  });
  expect(assignmentEvent?.sourcePrincipalId).not.toBeNull();
});

test("expiration stays paired with inception when the deadline is corrected", async () => {
  const { organizationId } = await registerBillingOrg();
  const trialEndsAt = await readProvisionedTrialEndsAt(organizationId);
  const correctedTrialEndsAt = new Date(trialEndsAt.getTime() + 60_000);
  await updateOrganizationBillingRow(organizationId, {
    trialEndsAt: correctedTrialEndsAt,
    trialExpiryNextAttemptAt: correctedTrialEndsAt,
  });

  expect(
    await runExpireOrganizationTrialWorkflow(
      db,
      organizationId,
      new Date(correctedTrialEndsAt.getTime() + 1),
    ),
  ).toBe(true);
  const lifecycle = await readLifecycleEvents(organizationId);
  expect(lifecycle).toHaveLength(2);
  expect(lifecycle[1]).toMatchObject({
    eventType: "free_trial_expired",
    occurredAt: correctedTrialEndsAt,
    sourceId: lifecycle[0]?.sourceId,
  });
});

test("trial expiration fails closed when its durable inception is missing", async () => {
  const { organizationId } = await registerBillingOrg();
  const trialEndsAt = await readProvisionedTrialEndsAt(organizationId);
  await clearLifecycleEvents(organizationId);

  await expect(
    runExpireOrganizationTrialWorkflow(
      db,
      organizationId,
      new Date(trialEndsAt.getTime() + 1),
    ),
  ).rejects.toThrow("Expired free trial has no initialization event");

  const billing = await readOrganizationBillingColumns(organizationId);
  expect(billing?.status).toBe("trialing");
  if (!billing) throw new Error("expected poison-pill billing row");
  expect(
    organizationCanSync(billing, new Date(trialEndsAt.getTime() + 1)),
  ).toBe(false);
  await updateOrganizationBillingRow(organizationId, {
    status: "local",
    trialEndsAt: null,
    trialExpiryNextAttemptAt: null,
  });
});

test("trial sweep backs off failures without starving later expirations", async () => {
  const organizationIds: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    organizationIds.push((await registerBillingOrg()).organizationId);
  }
  const trials = await db
    .select({
      organizationId: organizationBilling.organizationId,
      trialEndsAt: organizationBilling.trialEndsAt,
    })
    .from(organizationBilling)
    .where(inArray(organizationBilling.organizationId, organizationIds));
  expect(trials).toHaveLength(3);
  const ordered = trials
    .map((trial) => {
      if (!trial.trialEndsAt) throw new Error("expected provisioned trial");
      return { ...trial, trialEndsAt: trial.trialEndsAt };
    })
    .sort(
      (left, right) =>
        left.trialEndsAt.getTime() - right.trialEndsAt.getTime() ||
        left.organizationId.localeCompare(right.organizationId),
    );
  const failing = ordered[0];
  if (!failing) throw new Error("expected first trial");
  await clearLifecycleEvents(failing.organizationId);
  const now = new Date(
    Math.max(...ordered.map((trial) => trial.trialEndsAt.getTime())) + 1,
  );
  await withMutedConsoleError(async () => {
    expect(
      await runExpireOrganizationTrialsWorkflow(db, {
        limit: 2,
        now,
        organizationIds,
      }),
    ).toEqual({
      attentionRequired: 0,
      examined: 2,
      expired: 1,
      failed: 1,
    });
    expect(
      await runExpireOrganizationTrialsWorkflow(db, {
        limit: 2,
        now,
        organizationIds,
      }),
    ).toEqual({
      attentionRequired: 0,
      examined: 1,
      expired: 1,
      failed: 0,
    });
  });

  const billingRows = await db
    .select({
      organizationId: organizationBilling.organizationId,
      status: organizationBilling.status,
      trialExpiryAttemptCount: organizationBilling.trialExpiryAttemptCount,
      trialExpiryLastError: organizationBilling.trialExpiryLastError,
      trialExpiryNextAttemptAt: organizationBilling.trialExpiryNextAttemptAt,
    })
    .from(organizationBilling)
    .where(inArray(organizationBilling.organizationId, organizationIds));
  const byOrganizationId = new Map(
    billingRows.map((row) => [row.organizationId, row]),
  );
  expect(byOrganizationId.get(failing.organizationId)).toMatchObject({
    status: "trialing",
    trialExpiryAttemptCount: 1,
    trialExpiryLastError: "Expired free trial has no initialization event",
  });
  expect(
    byOrganizationId
      .get(failing.organizationId)
      ?.trialExpiryNextAttemptAt?.getTime(),
  ).toBeGreaterThan(now.getTime());
  for (const expired of ordered.slice(1)) {
    expect(byOrganizationId.get(expired.organizationId)?.status).toBe(
      "disabled",
    );
  }
});

test("trial sweep keeps retrying a repeatedly invalid lifecycle at the hourly cap", async () => {
  const { organizationId } = await registerBillingOrg();
  const trialEndsAt = await readProvisionedTrialEndsAt(organizationId);
  const now = new Date(trialEndsAt.getTime() + 1);
  await clearLifecycleEvents(organizationId);
  await updateOrganizationBillingRow(organizationId, {
    trialExpiryAttemptCount: 20,
    trialExpiryNextAttemptAt: now,
  });

  // Reporting is deliberately tied to this escalation, not to every attempt:
  // the backoff exists because early failures are expected to retry, so
  // reporting each one would bury the candidate that has exhausted it.
  const report = spyOn(background, "reportBackgroundFailure");
  await withMutedConsoleError(async () => {
    try {
      expect(
        await runExpireOrganizationTrialsWorkflow(db, {
          now,
          organizationIds: [organizationId],
        }),
      ).toEqual({
        attentionRequired: 1,
        examined: 1,
        expired: 0,
        failed: 1,
      });
      expect(report).toHaveBeenCalledTimes(1);
      expect(report.mock.calls[0]?.[0]).toBeInstanceOf(Error);
    } finally {
      report.mockRestore();
    }
    expect(
      await runExpireOrganizationTrialsWorkflow(db, {
        now,
        organizationIds: [organizationId],
      }),
    ).toEqual({
      attentionRequired: 0,
      examined: 0,
      expired: 0,
      failed: 0,
    });
  });

  expect(await readOrganizationBillingColumns(organizationId)).toMatchObject({
    trialExpiryAttemptCount: 21,
    trialExpiryLastError: "Expired free trial has no initialization event",
    trialExpiryNextAttemptAt: new Date(now.getTime() + 60 * 60 * 1000),
  });
});
