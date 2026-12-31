import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  blobStages,
  carriedRekeyStages,
  containerSyncTombstones,
  documentManifestObservations,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingSeatEvents,
  organizationBillingStripeSeats,
  organizationRosterEntries,
  purgedObjectReservations,
  rootAuditEvents,
  userDeviceStates,
  users,
  userTwoFactor,
  userTwoFactorRecoveryCodes,
} from "@tearleads/api-shared/schema";
import { and, count, eq, isNull, ne, or } from "drizzle-orm";
import { reconcileOrganizationBillingSeats } from "../../billing/organizationSeats";
import {
  appendOrganizationReadModelChangeInTransaction,
  recordOrganizationReadModelChangeAudience,
} from "../../organizations/readModel/readModelChanges";

async function releaseResidualSharedOrganizationSeat(input: {
  readonly now: Date;
  readonly organizationId: string;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<void> {
  const sourceId = `account-delete:${input.userId}`;
  const released = await input.tx
    .update(organizationBillingSeatAssignments)
    .set({
      releasedAt: input.now,
      releaseSourceId: sourceId,
      releaseSourceType: "billing_transition",
      updatedAt: input.now,
    })
    .where(
      and(
        eq(
          organizationBillingSeatAssignments.organizationId,
          input.organizationId,
        ),
        eq(organizationBillingSeatAssignments.userId, input.userId),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    )
    .returning({ id: organizationBillingSeatAssignments.id });

  if (released.length === 0) {
    return;
  }

  const [billing] = await input.tx
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      currentPeriodStartsAt: organizationBilling.currentPeriodStartsAt,
      seatCount: organizationBilling.seatCount,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, input.organizationId))
    .limit(1);
  const [activeCountRow] = await input.tx
    .select({ value: count() })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.organizationId, input.organizationId),
        eq(organizationRosterEntries.status, "active"),
      ),
    );

  await input.tx.insert(organizationBillingSeatEvents).values({
    activeSeatCount: activeCountRow?.value ?? 0,
    billingPeriodEndsAt: billing?.currentPeriodEndsAt ?? null,
    billingPeriodStartsAt: billing?.currentPeriodStartsAt ?? null,
    eventType: "seat_released",
    licensedSeatCount: billing?.seatCount ?? 0,
    organizationId: input.organizationId,
    quantityDelta: 0,
    sourceId,
    sourcePrincipalId: null,
    sourcePrincipalType: null,
    sourceType: "billing_transition",
    userId: input.userId,
  });
}

export async function disableSharedOrganizationsAndReconcileSeats(input: {
  readonly lockedHeadOrganizationIds: ReadonlySet<string>;
  readonly now: Date;
  readonly organizationIds: readonly string[];
  readonly purgingSharedOrganizationIds: ReadonlySet<string>;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<string[]> {
  const disabledOrganizationIds: string[] = [];
  for (const organizationId of input.organizationIds) {
    const changed = await input.tx
      .update(organizationRosterEntries)
      .set({
        disabledAt: input.now,
        disabledByUserId: input.userId,
        leaveRequest: null,
        status: "disabled",
        syncPausedAt: null,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(organizationRosterEntries.organizationId, organizationId),
          eq(organizationRosterEntries.userId, input.userId),
          eq(organizationRosterEntries.status, "active"),
        ),
      )
      .returning({ organizationId: organizationRosterEntries.organizationId });

    if (changed.length === 0) {
      continue;
    }

    disabledOrganizationIds.push(organizationId);
    if (input.lockedHeadOrganizationIds.has(organizationId)) {
      recordOrganizationReadModelChangeAudience(organizationId, [input.userId]);
      await appendOrganizationReadModelChangeInTransaction(input.tx, {
        lanes: ["directory"],
        organizationId,
      });
    }
    if (!input.purgingSharedOrganizationIds.has(organizationId)) {
      // `users.deletedAt` is already written in this transaction, so
      // reconciliation releases the deleted user's seat and immediately
      // promotes any waiting member in a seat-capped organization.
      await reconcileOrganizationBillingSeats({
        executor: input.tx,
        now: input.now,
        organizationId,
        source: {
          sourceId: `account-delete:${input.userId}`,
          sourceType: "billing_transition",
        },
      });
    }
    await releaseResidualSharedOrganizationSeat({
      now: input.now,
      organizationId,
      tx: input.tx,
      userId: input.userId,
    });
  }
  return disabledOrganizationIds;
}

async function scheduleOrganizationImmediatePurge(input: {
  readonly now: Date;
  readonly organizationId: string;
  readonly tx: DatabaseTransaction;
}): Promise<void> {
  await input.tx
    .update(organizationBilling)
    .set({
      checkoutAttemptExpiresAt: null,
      checkoutAttemptId: null,
      checkoutAttemptMode: null,
      checkoutAttemptSeatQuantity: null,
      checkoutAttemptStartedAt: null,
      checkoutAttemptUserId: null,
      disabledAt: input.now,
      nativeRestoreClaimedAt: null,
      nativeRestoreProvisioningRequestSha256: null,
      nativeRestoreProvisioningResponse: null,
      nativeRestoreUserId: null,
      purgeAfter: input.now,
      status: "disabled",
      updatedAt: input.now,
    })
    .where(
      and(
        eq(organizationBilling.organizationId, input.organizationId),
        ne(organizationBilling.status, "purged"),
        ne(organizationBilling.status, "deleting"),
      ),
    );

  await input.tx
    .update(organizationBillingStripeSeats)
    .set({ nextAttemptAt: null, updatedAt: input.now })
    .where(
      eq(organizationBillingStripeSeats.organizationId, input.organizationId),
    );
}

async function clearBuyerSharedCheckoutAttempt(input: {
  readonly now: Date;
  readonly organizationId: string;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<void> {
  // Only clear a checkout attempt initiated by the deleting buyer; never touch
  // another admin's active attempt or disable the surviving shared org.
  await input.tx
    .update(organizationBilling)
    .set({
      checkoutAttemptExpiresAt: null,
      checkoutAttemptId: null,
      checkoutAttemptMode: null,
      checkoutAttemptSeatQuantity: null,
      checkoutAttemptStartedAt: null,
      checkoutAttemptUserId: null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(organizationBilling.organizationId, input.organizationId),
        eq(organizationBilling.checkoutAttemptUserId, input.userId),
      ),
    );
}

export async function scrubUserRecordsAndSchedulePurge(input: {
  readonly buyerSharedOrganizationIds: readonly string[];
  readonly defaultOrganizationId: string;
  readonly now: Date;
  readonly purgingSharedOrganizationIds: readonly string[];
  readonly sourceIpAddress: string | null;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<void> {
  const { defaultOrganizationId, now, sourceIpAddress, tx, userId } = input;
  await tx
    .update(users)
    .set({
      deletedAt: now,
      lastActiveAt: null,
      registrationSourceIpAddress: null,
    })
    .where(eq(users.id, userId));

  await tx
    .delete(userTwoFactorRecoveryCodes)
    .where(eq(userTwoFactorRecoveryCodes.userId, userId));
  await tx.delete(userTwoFactor).where(eq(userTwoFactor.userId, userId));
  await tx
    .delete(purgedObjectReservations)
    .where(eq(purgedObjectReservations.ownerUserId, userId));
  await tx
    .delete(containerSyncTombstones)
    .where(
      or(
        eq(containerSyncTombstones.userId, userId),
        eq(containerSyncTombstones.organizationId, defaultOrganizationId),
      ),
    );
  await tx
    .delete(documentManifestObservations)
    .where(eq(documentManifestObservations.userId, userId));
  await tx
    .delete(carriedRekeyStages)
    .where(eq(carriedRekeyStages.ownerUserId, userId));
  // Mark staged multipart uploads expired rather than hard-deleting their rows
  // so object-storage cleanup can abort the uploads and delete their keys.
  await tx
    .update(blobStages)
    .set({ expiresAt: now })
    .where(eq(blobStages.ownerUserId, userId));

  // Keep signed user_device_states and user_devices.signingPublicKey intact so
  // historical shared-organization signature verification continues to work,
  // while wiping private key envelopes and the sealed user keyring under the
  // exclusive user device chain lock.
  await tx
    .update(userDeviceStates)
    .set({ keyEnvelopes: null, sealedUserKeyring: null })
    .where(eq(userDeviceStates.userId, userId));

  await tx.insert(rootAuditEvents).values({
    action: "auth.account.delete",
    actorUserId: userId,
    sourceIpAddress,
    targetOrganizationId: defaultOrganizationId,
    targetUserId: userId,
  });

  const purgingSet = new Set([
    defaultOrganizationId,
    ...input.purgingSharedOrganizationIds,
  ]);
  for (const organizationId of purgingSet) {
    await scheduleOrganizationImmediatePurge({ now, organizationId, tx });
  }
  for (const organizationId of input.buyerSharedOrganizationIds) {
    if (!purgingSet.has(organizationId)) {
      await clearBuyerSharedCheckoutAttempt({
        now,
        organizationId,
        tx,
        userId,
      });
    }
  }
}
