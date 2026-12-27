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
import { addUserToAdminGroup } from "../../../test/helpers/organizationAdmin";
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

test("promotes a waiting member to the freed seat immediately when a seated member deletes their account", async () => {
  const admin = createTestUser();
  await registerAndAuthenticateWithOrganization(admin);
  const seatedMember = createTestUser();
  await registerAndAuthenticateWithOrganization(seatedMember);
  const waitingMember = createTestUser();
  await registerAndAuthenticateWithOrganization(waitingMember);

  const sharedOrgId = await createSharedOrganizationForAccountDeletion(admin, {
    activateBilling: true,
  });
  await addMemberGroupUser({
    actor: admin,
    memberUserId: seatedMember.userId,
    organizationId: sharedOrgId,
  });
  await addMemberGroupUser({
    actor: admin,
    memberUserId: waitingMember.userId,
    organizationId: sharedOrgId,
  });

  // Cap the org at 2 licensed seats so admin + seatedMember hold seats and
  // waitingMember is left waiting without a seat.
  const futureEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: futureEnd,
      seatCount: 2,
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, sharedOrgId));
  await db
    .delete(organizationBillingSeatAssignments)
    .where(eq(organizationBillingSeatAssignments.organizationId, sharedOrgId));
  const now = new Date();
  await db.insert(organizationBillingSeatAssignments).values([
    {
      assignedAt: new Date(now.getTime() - 2_000),
      assignmentSourceId: "seed-admin-seat",
      assignmentSourceType: "billing_transition",
      organizationId: sharedOrgId,
      userId: admin.userId,
    },
    {
      assignedAt: new Date(now.getTime() - 1_000),
      assignmentSourceId: "seed-member-seat",
      assignmentSourceType: "billing_transition",
      organizationId: sharedOrgId,
      userId: seatedMember.userId,
    },
  ]);

  expect(await countOpenBillingSeats(sharedOrgId, seatedMember.userId)).toBe(1);
  expect(await countOpenBillingSeats(sharedOrgId, waitingMember.userId)).toBe(
    0,
  );

  const deleteRes = await submitDeleteAccount(seatedMember.token, {});
  expect(deleteRes.status).toBe(200);

  expect(await countOpenBillingSeats(sharedOrgId, seatedMember.userId)).toBe(0);
  expect(await countOpenBillingSeats(sharedOrgId, admin.userId)).toBe(1);
  expect(await countOpenBillingSeats(sharedOrgId, waitingMember.userId)).toBe(
    1,
  );
});

test("immediately purges a sole-member unbilled shared organization on account deletion", async () => {
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);
  const soleUnbilledOrgId =
    await createSharedOrganizationForAccountDeletion(user);

  const deleteRes = await submitDeleteAccount(user.token, {});
  expect(deleteRes.status).toBe(200);

  const [sharedBilling] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, soleUnbilledOrgId));
  expect(sharedBilling?.status).toBe("purged");
});

test("blocks the billing buyer of a shared org even with a co-admin while letting the non-buyer co-admin leave cleanly", async () => {
  const buyerAdmin = createTestUser();
  await registerAndAuthenticateWithOrganization(buyerAdmin);
  const coAdmin = createTestUser();
  await registerAndAuthenticateWithOrganization(coAdmin);

  // 1. Shared org with two admins and active billing owned by `buyerAdmin`.
  const paidOrgId = await createSharedOrganizationForAccountDeletion(
    buyerAdmin,
    { activateBilling: true },
  );
  await addUserToAdminGroup({
    actor: buyerAdmin,
    member: coAdmin,
    organizationId: paidOrgId,
  });
  await db
    .update(organizationBilling)
    .set({
      provider: "revenuecat",
      providerCustomerId: buyerAdmin.userId,
      providerProductId: "price_team_5",
      providerSubscriptionId: `sub_shared_buyer_${crypto.randomUUID()}`,
    })
    .where(eq(organizationBilling.organizationId, paidOrgId));

  // 2. Shared org with two admins and an unexpired Stripe checkout initiated by
  // `buyerAdmin` (before webhook settlement writes `providerCustomerId`).
  const checkoutOrgId = await createSharedOrganizationForAccountDeletion(
    buyerAdmin,
    { activateBilling: true },
  );
  await addUserToAdminGroup({
    actor: buyerAdmin,
    member: coAdmin,
    organizationId: checkoutOrgId,
  });
  await seedPendingStripeCheckoutAttempt({
    attemptId: "att_shared_buyer_checkout",
    organizationId: checkoutOrgId,
    userId: buyerAdmin.userId,
  });
  await db
    .update(organizationBilling)
    .set({ status: "local", trialEndsAt: null })
    .where(eq(organizationBilling.organizationId, checkoutOrgId));

  const expectedBlockedIds = [paidOrgId, checkoutOrgId].sort();
  const buyerStatus = await fetchDeletionStatus(buyerAdmin.token);
  expect(buyerStatus.canDelete).toBe(false);
  expect(
    buyerStatus.blockingSharedOrganizations.map((org) => org.organizationId),
  ).toEqual(expectedBlockedIds);

  const buyerDeleteRes = await submitDeleteAccount(buyerAdmin.token, {});
  expect(buyerDeleteRes.status).toBe(409);
  expect(await buyerDeleteRes.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization,
    organizationIds: expectedBlockedIds,
  });
  expect(await readUserDeletedAt(buyerAdmin.userId)).toBeNull();

  // The non-buyer co-admin can still delete their account and leave both orgs.
  const coAdminStatus = await fetchDeletionStatus(coAdmin.token);
  expect(coAdminStatus.canDelete).toBe(true);
  expect(coAdminStatus.blockingSharedOrganizations).toEqual([]);
  expect(coAdminStatus.leavingSharedOrganizationIds).toEqual(
    expectedBlockedIds,
  );

  const coAdminDeleteRes = await submitDeleteAccount(coAdmin.token, {});
  expect(coAdminDeleteRes.status).toBe(200);
  const coAdminBody = (await coAdminDeleteRes.json()) as DeleteAccountResponse;
  expect(coAdminBody.disabledSharedOrganizationIds).toEqual(expectedBlockedIds);
  expect(await readUserDeletedAt(coAdmin.userId)).not.toBeNull();
});
