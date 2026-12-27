import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  blobStages,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
  organizationReadModelHeads,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  ACCOUNT_DELETE_ERROR_CODES,
  type DeleteAccountResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  countOpenBillingSeats,
  createSharedOrganizationForAccountDeletion,
  fetchDeletionStatus,
  readUserDeletedAt,
  seedMultipartBlobStage,
  seedPendingStripeCheckoutAttempt,
  submitDeleteAccount,
} from "../../../test/helpers/auth/accountDeletionFixtures";
import { addMemberGroupUser } from "../../../test/helpers/organizationMember";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { reconcileOrganizationBillingSeats } from "../../workflows/billing/organizationSeats";

test("non-blocking shared org member deletion disables roster, advances directory cursor, cleans up staged blobs, releases seat, and resists subsequent policy/seat reconciliation", async () => {
  const admin = createTestUser();
  await registerAndAuthenticateWithOrganization(admin);
  const member = createTestUser();
  await registerAndAuthenticateWithOrganization(member);
  const sharedOrgId = await createSharedOrganizationForAccountDeletion(admin, {
    activateBilling: true,
  });
  await addMemberGroupUser({
    actor: admin,
    memberUserId: member.userId,
    organizationId: sharedOrgId,
  });

  // Give the shared org an open seat assignment for the member.
  const now = new Date();
  await db
    .update(organizationBilling)
    .set({ seatCount: 5, status: "active" })
    .where(eq(organizationBilling.organizationId, sharedOrgId));
  await db
    .insert(organizationBillingSeatAssignments)
    .values({
      assignedAt: now,
      assignmentSourceId: "test-seat",
      assignmentSourceType: "billing_transition",
      organizationId: sharedOrgId,
      userId: member.userId,
    })
    .onConflictDoNothing();

  // Seed a user-owned staged multipart upload in the shared org to verify
  // account deletion aborts and cleans up stages outside the personal org too.
  const { blobObjectStore } = getDefaultApiServiceRuntime();
  const {
    stageId: sharedStageId,
    storageKey: sharedStageKey,
    uploadId: sharedUploadId,
  } = await seedMultipartBlobStage({
    byteLength: 2048,
    organizationId: sharedOrgId,
    ownerUserId: member.userId,
    sha256: "c".repeat(64),
  });

  const [headBefore] = await db
    .select({ directoryCursor: organizationReadModelHeads.directoryCursor })
    .from(organizationReadModelHeads)
    .where(eq(organizationReadModelHeads.organizationId, sharedOrgId));
  invariant(headBefore, "expected read model head");

  const deleteRes = await submitDeleteAccount(member.token, {});
  expect(deleteRes.status).toBe(200);
  const deleted = (await deleteRes.json()) as DeleteAccountResponse;
  expect(deleted.disabledSharedOrganizationIds).toEqual([sharedOrgId]);

  await expect(
    blobObjectStore.listParts({
      key: sharedStageKey,
      uploadId: sharedUploadId,
    }),
  ).rejects.toThrow();
  expect(
    await db.select().from(blobStages).where(eq(blobStages.id, sharedStageId)),
  ).toHaveLength(0);

  const [roster] = await db
    .select()
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.organizationId, sharedOrgId),
        eq(organizationRosterEntries.userId, member.userId),
      ),
    );
  expect(roster?.status).toBe("disabled");
  expect(roster?.disabledAt).not.toBeNull();
  expect(roster?.disabledByUserId).toBe(member.userId);

  const [headAfter] = await db
    .select({ directoryCursor: organizationReadModelHeads.directoryCursor })
    .from(organizationReadModelHeads)
    .where(eq(organizationReadModelHeads.organizationId, sharedOrgId));
  invariant(headAfter, "expected read model head after");
  expect(headAfter.directoryCursor).toBeGreaterThan(headBefore.directoryCursor);

  const [seat] = await db
    .select()
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, sharedOrgId),
        eq(organizationBillingSeatAssignments.userId, member.userId),
      ),
    );
  expect(seat?.releasedAt).not.toBeNull();
  expect(seat?.releaseSourceId).toBe(`account-delete:${member.userId}`);

  const seatEvents = await db
    .select()
    .from(organizationBillingSeatEvents)
    .where(
      and(
        eq(organizationBillingSeatEvents.organizationId, sharedOrgId),
        eq(organizationBillingSeatEvents.userId, member.userId),
        eq(organizationBillingSeatEvents.eventType, "seat_released"),
      ),
    );
  expect(seatEvents).toHaveLength(1);
  expect(seatEvents[0]).toMatchObject({
    activeSeatCount: 1,
    eventType: "seat_released",
    licensedSeatCount: 5,
    quantityDelta: 0,
    sourceId: `account-delete:${member.userId}`,
    sourceType: "billing_transition",
  });

  // Subsequent Members policy write & standalone seat reconciliation must
  // succeed while keeping the deleted member disabled and without a seat.
  const secondMember = createTestUser();
  await registerAndAuthenticateWithOrganization(secondMember);
  await addMemberGroupUser({
    actor: admin,
    memberUserId: secondMember.userId,
    organizationId: sharedOrgId,
  });
  await reconcileOrganizationBillingSeats({
    executor: db,
    organizationId: sharedOrgId,
    source: {
      sourceId: "post-delete-reconcile",
      sourceType: "billing_transition",
    },
  });

  const [rosterAfterPolicyWrite] = await db
    .select({ status: organizationRosterEntries.status })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.organizationId, sharedOrgId),
        eq(organizationRosterEntries.userId, member.userId),
      ),
    );
  expect(rosterAfterPolicyWrite?.status).toBe("disabled");

  expect(await countOpenBillingSeats(sharedOrgId, member.userId)).toBe(0);
  expect(await countOpenBillingSeats(sharedOrgId, secondMember.userId)).toBe(1);
});

async function expectSoleAdminSharedOrgBlocked(
  user: ReturnType<typeof createTestUser>,
  organizationId: string,
): Promise<void> {
  const status = await fetchDeletionStatus(user.token);
  expect(status.canDelete).toBe(false);
  expect(status.blockingSharedOrganizations).toEqual([
    {
      hasActiveBilling: true,
      memberCount: 1,
      organizationId,
    },
  ]);
  const refused = await submitDeleteAccount(user.token, {});
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization,
    organizationIds: [organizationId],
  });
  expect(await readUserDeletedAt(user.userId)).toBeNull();
}

test("blocks sole-member shared org with an unexpired Stripe checkout or live Stripe seat binding", async () => {
  // (a) status = "local" with an unexpired checkoutAttemptId -> blocked 409.
  const checkoutAdmin = createTestUser();
  await registerAndAuthenticateWithOrganization(checkoutAdmin);
  const checkoutSharedOrgId =
    await createSharedOrganizationForAccountDeletion(checkoutAdmin);
  await seedPendingStripeCheckoutAttempt({
    attemptId: "att_shared_unsettled",
    organizationId: checkoutSharedOrgId,
    userId: checkoutAdmin.userId,
  });
  await db
    .update(organizationBilling)
    .set({ status: "local" })
    .where(eq(organizationBilling.organizationId, checkoutSharedOrgId));
  await expectSoleAdminSharedOrgBlocked(checkoutAdmin, checkoutSharedOrgId);

  // (b) status = "disabled" with a live Stripe seat binding -> blocked 409.
  const bindingAdmin = createTestUser();
  await registerAndAuthenticateWithOrganization(bindingAdmin);
  const bindingSharedOrgId =
    await createSharedOrganizationForAccountDeletion(bindingAdmin);
  await db
    .update(organizationBilling)
    .set({ status: "disabled" })
    .where(eq(organizationBilling.organizationId, bindingSharedOrgId));
  await db
    .insert(organizationBillingStripeSeats)
    .values({
      customerId: "cus_shared_live",
      organizationId: bindingSharedOrgId,
      priceId: "price_team_5",
      subscriptionId: "sub_shared_live",
      subscriptionItemId: "si_shared_live",
    })
    .onConflictDoUpdate({
      set: {
        customerId: "cus_shared_live",
        priceId: "price_team_5",
        subscriptionId: "sub_shared_live",
        subscriptionItemId: "si_shared_live",
      },
      target: organizationBillingStripeSeats.organizationId,
    });
  await expectSoleAdminSharedOrgBlocked(bindingAdmin, bindingSharedOrgId);
});
