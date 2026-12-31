import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  createSyntheticBillableOrg,
  readOpenSeatAssignmentUserIds,
  readOrganizationSeatCount,
  seedSyntheticGroupState,
} from "../../../test/helpers/billing/billingWorkflowFixtures";
import { reconcileOrganizationBillingSeats } from "./organizationSeats";

const NOW = new Date("2026-07-15T00:00:00.000Z");
const PERIOD_END = new Date("2026-08-01T00:00:00.000Z");

test("fresh seat capacity assigns an active administrator before other members", async () => {
  const adminUserId = crypto.randomUUID();
  const otherUserIds = Array.from({ length: 10 }, () => crypto.randomUUID());
  const { adminGroupId, memberGroupId, organizationId } =
    await createSyntheticBillableOrg({
      seatCount: 0,
      status: "trialing",
      trialEndsAt: PERIOD_END,
    });
  await seedSyntheticGroupState({
    groupId: memberGroupId,
    signedAt: NOW,
    signerUserId: adminUserId,
    stateHash: "admin-priority-members",
    userIds: [adminUserId, ...otherUserIds],
  });
  await seedSyntheticGroupState({
    groupId: adminGroupId,
    signedAt: NOW,
    signerUserId: adminUserId,
    stateHash: "admin-priority-admins",
    userIds: [adminUserId],
  });

  await reconcileOrganizationBillingSeats({
    executor: db,
    now: NOW,
    organizationId,
    source: { sourceId: "trial-start", sourceType: "billing_transition" },
  });

  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
    [adminUserId, ...otherUserIds.toSorted().slice(0, 9)].sort(),
  );
});

test("an active zero-capacity row initializes and assigns a fixed tier", async () => {
  const adminUserId = crypto.randomUUID();
  const memberUserId = crypto.randomUUID();
  const { adminGroupId, memberGroupId, organizationId } =
    await createSyntheticBillableOrg({
      currentPeriodEndsAt: PERIOD_END,
      currentPeriodStartsAt: NOW,
      seatCount: 0,
      status: "active",
    });
  await seedSyntheticGroupState({
    groupId: memberGroupId,
    signedAt: NOW,
    signerUserId: adminUserId,
    stateHash: "active-zero-members",
    userIds: [adminUserId, memberUserId],
  });
  await seedSyntheticGroupState({
    groupId: adminGroupId,
    signedAt: NOW,
    signerUserId: adminUserId,
    stateHash: "active-zero-admins",
    userIds: [adminUserId],
  });

  await reconcileOrganizationBillingSeats({
    executor: db,
    now: NOW,
    organizationId,
    source: { sourceId: "active-zero", sourceType: "provider_event" },
  });

  expect(await readOrganizationSeatCount(organizationId)).toBe(5);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
    [adminUserId, memberUserId].sort(),
  );
});
