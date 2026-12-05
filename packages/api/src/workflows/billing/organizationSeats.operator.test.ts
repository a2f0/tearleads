import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingStripeSeats,
  organizations,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { getLargestSyncBillingTier } from "@tearleads/validators/billing";
import { and, eq, isNull } from "drizzle-orm";
import { joinOrg } from "../../../test/helpers/organizationMembership";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { testOperatorOrganization } from "../../../test/helpers/rootOperator";
import { listUsersReachableFromCurrentGroup } from "../organizations/principalReachability";

async function openSeatUserIds(organizationId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: organizationBillingSeatAssignments.userId })
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, organizationId),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    );
  return rows.map((row) => row.userId).sort();
}

/** The Stripe seat outbox row, which the trial before designation wrote. */
function stripeSeatRows(organizationId: string) {
  return db
    .select()
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
}

async function licensedSeatCount(organizationId: string): Promise<number> {
  const [row] = await db
    .select({ seatCount: organizationBilling.seatCount })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  if (!row) throw new Error("expected the operator organization's billing");
  return row.seatCount;
}

test("the operator organization licenses a sync seat for each member it gains, past the largest plan", async () => {
  const { admin, organizationId } = await testOperatorOrganization();
  const [organization] = await db
    .select({ memberGroupId: organizations.memberGroupId })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  if (!organization) throw new Error("expected the operator organization");
  const listMembers = () =>
    listUsersReachableFromCurrentGroup({
      executor: db,
      groupId: organization.memberGroupId,
    });
  // Exactly full: a paid organization would keep this capacity, so one more
  // member would have no seat to sync with.
  const seated = await openSeatUserIds(organizationId);
  await db
    .update(organizationBilling)
    .set({ seatCount: seated.length })
    .where(eq(organizationBilling.organizationId, organizationId));

  const stripeSeatsBefore = await stripeSeatRows(organizationId);

  // Enough newcomers to pass the largest plan, which no Stripe tier covers.
  const newcomerCount = Math.max(
    1,
    getLargestSyncBillingTier().seatLimit + 1 - (await listMembers()).length,
  );
  const newcomers = Array.from({ length: newcomerCount }, () =>
    createTestUser(),
  );
  await Promise.all(newcomers.map((user) => registerAndAuthenticate(user)));
  for (const newcomer of newcomers) {
    await joinOrg(organizationId, admin, newcomer);
  }

  const members = await listMembers();
  expect(members.length).toBeGreaterThan(getLargestSyncBillingTier().seatLimit);
  expect(members).toEqual(
    expect.arrayContaining(newcomers.map((user) => user.userId)),
  );
  expect(await openSeatUserIds(organizationId)).toEqual([...members].sort());
  expect(await licensedSeatCount(organizationId)).toBe(members.length);
  // No Stripe plan to size: the seat outbox is never asked to.
  expect(await stripeSeatRows(organizationId)).toEqual(stripeSeatsBefore);
}, 60_000);
