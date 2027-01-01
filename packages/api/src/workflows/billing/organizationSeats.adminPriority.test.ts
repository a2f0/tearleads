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

async function seedAndReconcileAdminOrg(input: {
  readonly adminUserId: string;
  readonly billing: Parameters<typeof createSyntheticBillableOrg>[0];
  readonly memberUserIds: readonly string[];
  readonly prefix: string;
  readonly source: Parameters<
    typeof reconcileOrganizationBillingSeats
  >[0]["source"];
}): Promise<string> {
  const { adminGroupId, memberGroupId, organizationId } =
    await createSyntheticBillableOrg(input.billing);
  await seedSyntheticGroupState({
    groupId: memberGroupId,
    signedAt: NOW,
    signerUserId: input.adminUserId,
    stateHash: `${input.prefix}-members`,
    userIds: input.memberUserIds,
  });
  await seedSyntheticGroupState({
    groupId: adminGroupId,
    signedAt: NOW,
    signerUserId: input.adminUserId,
    stateHash: `${input.prefix}-admins`,
    userIds: [input.adminUserId],
  });
  await reconcileOrganizationBillingSeats({
    executor: db,
    now: NOW,
    organizationId,
    source: input.source,
  });
  return organizationId;
}

test("fresh seat capacity assigns an active administrator before other members", async () => {
  const adminUserId = crypto.randomUUID();
  const otherUserIds = Array.from({ length: 10 }, () => crypto.randomUUID());
  const organizationId = await seedAndReconcileAdminOrg({
    adminUserId,
    billing: { seatCount: 0, status: "trialing", trialEndsAt: PERIOD_END },
    memberUserIds: [adminUserId, ...otherUserIds],
    prefix: "admin-priority",
    source: { sourceId: "trial-start", sourceType: "billing_transition" },
  });

  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
    [adminUserId, ...otherUserIds.toSorted().slice(0, 9)].sort(),
  );
});

test("an active zero-capacity row initializes and assigns a fixed tier", async () => {
  const adminUserId = crypto.randomUUID();
  const memberUserId = crypto.randomUUID();
  const organizationId = await seedAndReconcileAdminOrg({
    adminUserId,
    billing: {
      currentPeriodEndsAt: PERIOD_END,
      currentPeriodStartsAt: NOW,
      seatCount: 0,
      status: "active",
    },
    memberUserIds: [adminUserId, memberUserId],
    prefix: "active-zero",
    source: { sourceId: "active-zero", sourceType: "provider_event" },
  });

  expect(await readOrganizationSeatCount(organizationId)).toBe(5);
  expect(await readOpenSeatAssignmentUserIds(organizationId)).toEqual(
    [adminUserId, memberUserId].sort(),
  );
});
