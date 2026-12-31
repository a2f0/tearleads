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

async function createDefaultBillableOrg() {
  return createSyntheticBillableOrg({
    currentPeriodEndsAt: PERIOD_END,
    currentPeriodStartsAt: PERIOD_START,
    seatCount: 1,
    status: "active",
  });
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
  const { memberGroupId, organizationId } = await createDefaultBillableOrg();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const userC = crypto.randomUUID();

  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: userA,
    stateHash: "state-1",
    userIds: [userA],
    version: 1,
  });
  expect(await readOrganizationSeatCount(organizationId)).toBe(1);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual([userA]);

  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: userA,
    stateHash: "state-2",
    userIds: [userB],
    version: 2,
  });
  expect(await readOrganizationSeatCount(organizationId)).toBe(1);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual([userB]);

  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: userB,
    stateHash: "state-3",
    userIds: [userB, userC],
    version: 3,
  });
  expect(await readOrganizationSeatCount(organizationId)).toBe(1);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual([userB]);
  expect(await readSeatEventTypes(organizationId)).not.toContain(
    "licensed_seat_count_increased",
  );
});

test("an empty roster retains purchased capacity across billing periods", async () => {
  const { memberGroupId, organizationId } = await createDefaultBillableOrg();
  const userId = crypto.randomUUID();
  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: userId,
    stateHash: "state-1",
    userIds: [userId],
    version: 1,
  });
  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: userId,
    stateHash: "state-2",
    userIds: [],
    version: 2,
  });
  expect(await readOrganizationSeatCount(organizationId)).toBe(1);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual([]);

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
  const { memberGroupId, organizationId } = await createDefaultBillableOrg();
  // Keep this row outside the seat-worker fixture's earlier claim window when
  // Bun runs billing test files concurrently against the shared test database.
  const reconcileNow = new Date(NOW.getTime() + 24 * 60 * 60 * 1000);
  const userId = crypto.randomUUID();
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    priceId: "price_solo",
    subscriptionId: "sub_solo_floor",
    subscriptionItemId: "si_solo_floor",
  });
  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: reconcileNow,
    organizationId,
    signedAt: NOW,
    signerUserId: userId,
    stateHash: "stripe-floor-state-1",
    userIds: [userId],
    version: 1,
  });
  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: reconcileNow,
    organizationId,
    signedAt: NOW,
    signerUserId: userId,
    stateHash: "stripe-floor-state-2",
    userIds: [],
    version: 2,
  });

  expect(await readOrganizationSeatCount(organizationId)).toBe(1);
  expect(await readStripeSeatsRow(organizationId)).toMatchObject({
    desiredPaidCapacity: 1,
    desiredRenewalQuantity: 1,
  });
});

test("initializing a period key preserves purchased capacity", async () => {
  const { memberGroupId, organizationId } = await createDefaultBillableOrg();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  await db
    .update(organizationBilling)
    .set({ seatCount: 5, seatPeriodKey: null })
    .where(eq(organizationBilling.organizationId, organizationId));
  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: userA,
    stateHash: "migrated-state-1",
    userIds: [userA, userB],
    version: 1,
  });

  expect(await readOrganizationSeatCount(organizationId)).toBe(5);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
    [userA, userB].sort(),
  );
  expect(await readStripeSeatsRow(organizationId)).toMatchObject({
    desiredPaidCapacity: 5,
    desiredRenewalQuantity: 5,
  });
});

test("an over-capacity roster preserves the historic seats and bounds the new user", async () => {
  const { memberGroupId, organizationId } = await createDefaultBillableOrg();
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
  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: historicUserIds[0],
    stateHash: "native-over-capacity-state-1",
    userIds: historicUserIds,
    version: 1,
  });
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
    [...historicUserIds].sort(),
  );

  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: historicUserIds[0],
    stateHash: "native-over-capacity-state-2",
    userIds: [...historicUserIds, sixthUserId],
    version: 2,
  });

  expect(await readOrganizationSeatCount(organizationId)).toBe(5);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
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
  await seedAndReconcileMemberGroup({
    groupId: memberGroupId,
    now: NOW,
    organizationId,
    signerUserId: historicUserIds[1],
    stateHash: "native-over-capacity-state-3",
    userIds: [...remainingHistoricUserIds, sixthUserId],
    version: 3,
  });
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
  const { memberGroupId, organizationId } = await createDefaultBillableOrg();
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

  expect(await readOrganizationSeatCount(organizationId)).toBe(1);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual([
    billedUser,
  ]);
});
