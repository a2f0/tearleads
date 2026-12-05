import { expect, test } from "bun:test";
import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  LAPSED_BILLING_PURGE_GRACE_MS,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { asc, eq } from "drizzle-orm";
import { designateOperatorOrganization } from "./operatorOrganization";
import {
  insertOrganization,
  NOW,
  readAudit,
  readBilling,
  readDesignatedId,
  readDesignationId,
  withDatabase,
} from "./operatorOrganization.testUtils";

function readSeatAssignments(db: ApiDatabase, organizationId: string) {
  return db
    .select({
      assignmentSourceId: organizationBillingSeatAssignments.assignmentSourceId,
      assignmentSourceType:
        organizationBillingSeatAssignments.assignmentSourceType,
      releaseSourceId: organizationBillingSeatAssignments.releaseSourceId,
      releaseSourceType: organizationBillingSeatAssignments.releaseSourceType,
      releasedAt: organizationBillingSeatAssignments.releasedAt,
      userId: organizationBillingSeatAssignments.userId,
    })
    .from(organizationBillingSeatAssignments)
    .where(
      eq(organizationBillingSeatAssignments.organizationId, organizationId),
    )
    .orderBy(asc(organizationBillingSeatAssignments.userId));
}

function readSeatEvents(db: ApiDatabase, organizationId: string) {
  return db
    .select({
      eventType: organizationBillingSeatEvents.eventType,
      licensedSeatCount: organizationBillingSeatEvents.licensedSeatCount,
      quantityDelta: organizationBillingSeatEvents.quantityDelta,
      sourceId: organizationBillingSeatEvents.sourceId,
      sourceType: organizationBillingSeatEvents.sourceType,
      userId: organizationBillingSeatEvents.userId,
    })
    .from(organizationBillingSeatEvents)
    .where(eq(organizationBillingSeatEvents.organizationId, organizationId))
    .orderBy(
      asc(organizationBillingSeatEvents.eventType),
      asc(organizationBillingSeatEvents.userId),
    );
}

const HOUR_MS = 60 * 60 * 1000;

function designate(db: ApiDatabase, organizationId: string, replace = false) {
  return designateOperatorOrganization(db, { organizationId, replace }, NOW);
}

test("designation gives every member a sync seat, recorded under the designation", async () => {
  await withDatabase(async (db) => {
    const [admin, ...members] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    if (!admin) throw new Error("expected an administrator");
    const organizationId = await insertOrganization(db, {
      adminIds: [admin],
      memberIds: members,
    });
    const everyone = [admin, ...members].sort();

    await designate(db, organizationId);

    const designationId = await readDesignationId(db, organizationId);
    expect(await readBilling(db, organizationId)).toMatchObject({
      seatCount: 3,
      seatPeriodKey: "paid:open:open",
      status: "active",
    });
    expect(await readSeatAssignments(db, organizationId)).toEqual(
      everyone.map((userId) => ({
        assignmentSourceId: designationId,
        assignmentSourceType: "billing_transition",
        releaseSourceId: null,
        releaseSourceType: null,
        releasedAt: null,
        userId,
      })),
    );
    const source = {
      sourceId: designationId,
      sourceType: "billing_transition" as const,
    };
    expect(await readSeatEvents(db, organizationId)).toEqual([
      {
        ...source,
        eventType: "licensed_seat_count_initialized",
        licensedSeatCount: 3,
        quantityDelta: 3,
        userId: null,
      },
      ...everyone.map((userId) => ({
        ...source,
        eventType: "seat_assigned" as const,
        licensedSeatCount: 3,
        quantityDelta: 0,
        userId,
      })),
    ]);
  });
}, 15_000);

test("a replaced operator organization lapses as a revoked subscription does", async () => {
  await withDatabase(async (db) => {
    const operators = [crypto.randomUUID(), crypto.randomUUID()].sort();
    const first = await insertOrganization(db, { adminIds: operators });
    const second = await insertOrganization(db, {
      adminIds: [crypto.randomUUID()],
    });
    await designate(db, first);

    await designate(db, second, true);

    const replacementId = await readDesignationId(db, second);
    expect(await readBilling(db, first)).toMatchObject({
      disabledAt: NOW,
      purgeAfter: new Date(NOW.getTime() + LAPSED_BILLING_PURGE_GRACE_MS),
      seatCount: 0,
      seatPeriodKey: null,
      status: "disabled",
    });
    expect(
      (await readSeatAssignments(db, first)).map((assignment) => ({
        releaseSourceId: assignment.releaseSourceId,
        releaseSourceType: assignment.releaseSourceType,
        releasedAt: assignment.releasedAt,
      })),
    ).toEqual(
      operators.map(() => ({
        releaseSourceId: replacementId,
        releaseSourceType: "billing_transition",
        releasedAt: NOW,
      })),
    );
    const released = (await readSeatEvents(db, first)).filter(
      (event) => event.sourceId === replacementId,
    );
    expect(released).toEqual([
      {
        eventType: "licensed_seat_count_reset",
        licensedSeatCount: 0,
        quantityDelta: -2,
        sourceId: replacementId,
        sourceType: "billing_transition",
        userId: null,
      },
      ...operators.map((userId) => ({
        eventType: "seat_released" as const,
        licensedSeatCount: 0,
        quantityDelta: 0,
        sourceId: replacementId,
        sourceType: "billing_transition" as const,
        userId,
      })),
    ]);
  });
}, 15_000);

test("designation refuses organizations whose billing cannot carry root", async () => {
  await withDatabase(async (db) => {
    const soon = new Date(NOW.getTime() + 60_000);
    const past = new Date(NOW.getTime() - 60_000);
    const refusals: Array<[string, string]> = [
      [
        await insertOrganization(db, { billing: { status: "purged" } }),
        "is purged",
      ],
      [
        await insertOrganization(db, { billing: { status: "deleting" } }),
        "is deleting",
      ],
      [
        await insertOrganization(db, {
          billing: { purgeAfter: past, status: "disabled" },
        }),
        "is past its purge date",
      ],
      // Funded some other way, with nothing left to cancel.
      [
        await insertOrganization(db, { billing: { status: "active" } }),
        "is active",
      ],
      ...(await Promise.all(
        [
          { provider: "revenuecat" as const, status: "active" as const },
          { checkoutAttemptExpiresAt: soon },
          // An attempt with no expiry is still settling.
          { checkoutAttemptId: crypto.randomUUID() },
          // Expired here an hour ago, but Stripe can still take payment.
          {
            checkoutAttemptExpiresAt: past,
            checkoutAttemptId: crypto.randomUUID(),
            checkoutAttemptStartedAt: new Date(NOW.getTime() - 23 * HOUR_MS),
          },
          { providerProductId: "promotional:sync" },
          { providerTransactionId: "transaction" },
          { entitlementId: "sync" },
        ].map(
          async (billing): Promise<[string, string]> => [
            await insertOrganization(db, { billing }),
            "has a payment provider subscription or checkout",
          ],
        ),
      )),
      ...(await Promise.all(
        [
          { status: "trialing" as const, trialEndsAt: soon },
          { seatCount: 1 },
        ].map(
          async (billing): Promise<[string, string]> => [
            await insertOrganization(db, { billing }),
            "has a trial or sync seats",
          ],
        ),
      )),
    ];
    for (const binding of [
      { subscriptionId: "sub_fixture" },
      { subscriptionItemId: "si_fixture" },
    ]) {
      const stripeBound = await insertOrganization(db);
      await db
        .insert(organizationBillingStripeSeats)
        .values({ organizationId: stripeBound, ...binding });
      refusals.push([
        stripeBound,
        "has a payment provider subscription or checkout",
      ]);
    }
    const seated = await insertOrganization(db);
    await db.insert(organizationBillingSeatAssignments).values({
      assignedAt: past,
      assignmentSourceId: "fixture",
      assignmentSourceType: "billing_transition",
      organizationId: seated,
      userId: crypto.randomUUID(),
    });
    refusals.push([seated, "has a trial or sync seats"]);

    for (const [organizationId, reason] of refusals) {
      await expect(designate(db, organizationId)).rejects.toThrow(
        `Organization ${organizationId} ${reason}`,
      );
    }
    expect(await readDesignatedId(db)).toEqual([]);
    expect(await readAudit(db)).toEqual([]);

    // A lapsed organization still within its grace can be designated, as can
    // one whose checkout Stripe can no longer settle.
    const lapsed = await insertOrganization(db, {
      billing: { purgeAfter: soon, status: "disabled" },
    });
    await designate(db, lapsed);
    expect((await readBilling(db, lapsed))?.status).toBe("active");
    const abandoned = await insertOrganization(db, {
      billing: {
        checkoutAttemptExpiresAt: new Date(NOW.getTime() - 26 * HOUR_MS),
        checkoutAttemptId: crypto.randomUUID(),
        checkoutAttemptStartedAt: new Date(NOW.getTime() - 48 * HOUR_MS),
      },
    });
    await designate(db, abandoned, true);
    expect((await readBilling(db, abandoned))?.status).toBe("active");
  });
}, 15_000);
