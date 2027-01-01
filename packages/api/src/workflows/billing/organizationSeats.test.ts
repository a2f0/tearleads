import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  createSyntheticBillableOrg,
  readOpenSeatAssignmentUserIds,
  readOrganizationSeatCount,
  seedAndReconcileMemberGroup,
  seedSyntheticGroupState,
} from "../../../test/helpers/billing/billingWorkflowFixtures";
import { reconcileOrganizationBillingSeats } from "./organizationSeats";
import { loadOrganizationBillingSeatUsage } from "./organizationSeatUsage";
import { assertOrganizationCanSync } from "./organizationSyncEligibility";

const PERIOD_START = new Date("2026-07-01T00:00:00.000Z");
const PERIOD_END = new Date("2026-08-01T00:00:00.000Z");
const NOW = new Date("2026-07-15T00:00:00.000Z");

async function createOrgSeatHarness(now = NOW, signedAt?: Date) {
  const { memberGroupId, organizationId } = await createSyntheticBillableOrg({
    currentPeriodEndsAt: PERIOD_END,
    currentPeriodStartsAt: PERIOD_START,
    seatCount: 1,
    status: "active",
  });
  return {
    memberGroupId,
    organizationId,
    reconcileMembers: (
      version: number,
      stateHash: string,
      signerUserId: string,
      userIds: readonly string[],
    ) =>
      seedAndReconcileMemberGroup({
        groupId: memberGroupId,
        now,
        organizationId,
        ...(signedAt ? { signedAt } : {}),
        signerUserId,
        stateHash,
        userIds,
        version,
      }),
  };
}

async function expectSeatCapacityAndAssignments(
  organizationId: string,
  expectedSeatCount: number,
  expectedUserIds: readonly string[],
) {
  expect(await readOrganizationSeatCount(organizationId)).toBe(
    expectedSeatCount,
  );
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual([
    ...expectedUserIds,
  ]);
}

async function readSeatEventTypes(organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ eventType: organizationBillingSeatEvents.eventType })
    .from(organizationBillingSeatEvents)
    .where(eq(organizationBillingSeatEvents.organizationId, organizationId));
  return rows.map((row) => row.eventType);
}

async function readStripeSeatsRow(organizationId: string) {
  const [stripeSeats] = await db
    .select()
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  return stripeSeats;
}

test("seat accounting reuses released seats without growing purchased capacity", async () => {
  const { organizationId, reconcileMembers } = await createOrgSeatHarness();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const userC = crypto.randomUUID();

  await reconcileMembers(1, "state-1", userA, [userA]);
  await expectSeatCapacityAndAssignments(organizationId, 1, [userA]);

  await reconcileMembers(2, "state-2", userA, [userB]);
  await expectSeatCapacityAndAssignments(organizationId, 1, [userB]);

  await reconcileMembers(3, "state-3", userB, [userB, userC]);
  await expectSeatCapacityAndAssignments(organizationId, 1, [userB]);
  expect(await readSeatEventTypes(organizationId)).not.toContain(
    "licensed_seat_count_increased",
  );
});

test("an empty roster retains purchased capacity across billing periods", async () => {
  const { organizationId, reconcileMembers } = await createOrgSeatHarness();
  const userId = crypto.randomUUID();
  await reconcileMembers(1, "state-1", userId, [userId]);
  await reconcileMembers(2, "state-2", userId, []);
  await expectSeatCapacityAndAssignments(organizationId, 1, []);

  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: new Date("2026-09-01T00:00:00.000Z"),
      currentPeriodStartsAt: PERIOD_END,
    })
    .where(eq(organizationBilling.organizationId, organizationId));
  await reconcileOrganizationBillingSeats({
    executor: db,
    now: new Date("2026-08-02T00:00:00.000Z"),
    organizationId,
    source: { sourceId: "renewal-1", sourceType: "provider_event" },
  });

  expect(await readOrganizationSeatCount(organizationId)).toBe(1);
  // A live Stripe subscription retains one billable seat even while its
  // effective Members group is empty.
  expect(await readStripeSeatsRow(organizationId)).toMatchObject({
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
  });
});

test("an active Stripe org with an empty roster retains the Solo floor", async () => {
  // Keep this row outside the seat-worker fixture's earlier claim window when
  // Bun runs billing test files concurrently against the shared test database.
  const reconcileNow = new Date(NOW.getTime() + 24 * 60 * 60 * 1000);
  const { organizationId, reconcileMembers } = await createOrgSeatHarness(
    reconcileNow,
    NOW,
  );
  const userId = crypto.randomUUID();
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    priceId: "price_solo",
    subscriptionId: "sub_solo_floor",
    subscriptionItemId: "si_solo_floor",
  });
  await reconcileMembers(1, "stripe-floor-state-1", userId, [userId]);
  await reconcileMembers(2, "stripe-floor-state-2", userId, []);

  expect(await readOrganizationSeatCount(organizationId)).toBe(1);
  expect(await readStripeSeatsRow(organizationId)).toMatchObject({
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
  });
});

test("initializing a period key preserves purchased capacity", async () => {
  const { organizationId, reconcileMembers } = await createOrgSeatHarness();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  await db
    .update(organizationBilling)
    .set({ seatCount: 5, seatPeriodKey: null })
    .where(eq(organizationBilling.organizationId, organizationId));
  await reconcileMembers(1, "migrated-state-1", userA, [userA, userB]);

  await expectSeatCapacityAndAssignments(
    organizationId,
    5,
    [userA, userB].sort(),
  );
  expect(await readStripeSeatsRow(organizationId)).toMatchObject({
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
  });
});

test("an over-capacity roster preserves the historic seats and bounds the new user", async () => {
  const { organizationId, reconcileMembers } = await createOrgSeatHarness();
  const historicUserIds = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ] as const;
  const sixthUserId = crypto.randomUUID();
  await db
    .update(organizationBilling)
    .set({
      provider: "revenuecat",
      providerProductId: "sync_team_5_monthly",
      seatCount: 5,
    })
    .where(eq(organizationBilling.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    priceId: null,
    subscriptionId: `sub_quarantined_${organizationId}`,
    subscriptionItemId: `si_quarantined_${organizationId}`,
  });
  await reconcileMembers(
    1,
    "native-over-capacity-state-1",
    historicUserIds[0],
    historicUserIds,
  );
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
    [...historicUserIds].sort(),
  );

  await reconcileMembers(
    2,
    "native-over-capacity-state-2",
    historicUserIds[0],
    [...historicUserIds, sixthUserId],
  );

  await expectSeatCapacityAndAssignments(
    organizationId,
    5,
    [...historicUserIds].sort(),
  );
  for (const userId of historicUserIds) {
    await expect(
      assertOrganizationCanSync(db, organizationId, userId, NOW),
    ).resolves.toBeUndefined();
  }
  await expect(
    assertOrganizationCanSync(db, organizationId, sixthUserId, NOW),
  ).rejects.toThrow("No sync seat is assigned");
  expect(
    await loadOrganizationBillingSeatUsage({
      executor: db,
      organizationId,
      sessionUserId: sixthUserId,
    }),
  ).toEqual({
    assignedSeatCount: 5,
    assignedUserIds: [...historicUserIds].sort(),
    currentUserHasSyncSeat: false,
  });

  const remainingHistoricUserIds = historicUserIds.slice(1);
  await reconcileMembers(
    3,
    "native-over-capacity-state-3",
    historicUserIds[1],
    [...remainingHistoricUserIds, sixthUserId],
  );
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
    [...remainingHistoricUserIds, sixthUserId].sort(),
  );
  await expect(
    assertOrganizationCanSync(db, organizationId, sixthUserId, NOW),
  ).resolves.toBeUndefined();
});

test("seats count the Members group's own members and nobody else's", async () => {
  // Billing bills whoever the Members group lists, and only them. Group nesting
  // is gone, so belonging to some other group in the organization can never
  // pull a user onto the invoice — a guard worth pinning explicitly, because a
  // reintroduced transitive walk here would silently change what customers pay.
  const { memberGroupId, organizationId } = await createOrgSeatHarness();
  const billedUser = crypto.randomUUID();
  const otherGroupUserA = crypto.randomUUID();
  const otherGroupUserB = crypto.randomUUID();

  await seedSyntheticGroupState({
    groupId: memberGroupId,
    signedAt: NOW,
    signerUserId: billedUser,
    stateHash: "state-1",
    userIds: [billedUser],
    version: 1,
  });
  await seedSyntheticGroupState({
    groupId: crypto.randomUUID(),
    signedAt: NOW,
    signerUserId: otherGroupUserA,
    stateHash: "other-group-state-1",
    userIds: [otherGroupUserA, otherGroupUserB],
    version: 1,
  });

  await reconcileOrganizationBillingSeats({
    executor: db,
    now: NOW,
    organizationId,
    source: { sourceId: "state-1", sourceType: "principal_state" },
  });

  await expectSeatCapacityAndAssignments(organizationId, 1, [billedUser]);
});
