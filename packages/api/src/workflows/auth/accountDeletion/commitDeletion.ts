import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  blobStages,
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
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { and, asc, count, eq, isNull, ne, or } from "drizzle-orm";
import type { StripeApiDeps } from "../../../billing/stripeApi";
import { reconcileOrganizationBillingSeats } from "../../billing/organizationSeats";
import {
  appendOrganizationReadModelChangeInTransaction,
  lockOrganizationReadModelHeadForUpdateInTransaction,
  recordOrganizationReadModelChangeAudience,
} from "../../organizations/readModelChanges";
import { holdsRootSql } from "../../root/operatorOrganization";
import { lockUserDeviceChain } from "../userDevices/store";
import {
  assertAccountDeletionEligible,
  evaluateAccountDeletionPreflight,
} from "./preflight";
import {
  type AccountDeletionCommitResult,
  AccountDeletionError,
  type AccountDeletionPreflightState,
  type AccountDeletionStripeSnapshot,
} from "./types";

function assertStripeSnapshotMatchesBeforeCommit(input: {
  readonly expectedStripeSnapshot: AccountDeletionStripeSnapshot;
  readonly preflight: AccountDeletionPreflightState;
  readonly stripeCheckedBeforeCommit: boolean;
}): void {
  const actual = input.preflight.stripeSnapshot;
  const expected = input.expectedStripeSnapshot;
  const changed =
    expected.canCancelDirectly !== actual.canCancelDirectly ||
    expected.checkoutAttemptId !== actual.checkoutAttemptId ||
    expected.stripeCustomerId !== actual.stripeCustomerId ||
    expected.stripeSubscriptionId !== actual.stripeSubscriptionId;
  const uncheckedStripePresent =
    !input.stripeCheckedBeforeCommit &&
    (input.preflight.status.personalBilling.canCancelDirectly ||
      input.preflight.hasUnexpiredStripeCheckout ||
      input.preflight.hasStripeSeatBinding);
  if (changed || uncheckedStripePresent) {
    throw new AccountDeletionError(
      "Stripe billing state changed during account deletion; retry to cancel before deleting",
      502,
      ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
    );
  }
}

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

async function disableSharedOrganizationsAndReconcileSeats(input: {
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

async function scrubUserRecordsAndSchedulePurge(input: {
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

  for (const organizationId of [
    defaultOrganizationId,
    ...input.purgingSharedOrganizationIds,
  ]) {
    await scheduleOrganizationImmediatePurge({ now, organizationId, tx });
  }
}

async function lockAccountDeletionOrganizationHeads(
  tx: DatabaseTransaction,
  input: {
    readonly defaultOrganizationId: string;
    readonly userId: string;
  },
): Promise<ReadonlySet<string>> {
  const activeOrgRows = await tx
    .select({ organizationId: organizationRosterEntries.organizationId })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.userId, input.userId),
        eq(organizationRosterEntries.status, "active"),
      ),
    )
    .orderBy(asc(organizationRosterEntries.organizationId));

  // Lock the personal org head alongside active shared orgs in canonical UUID
  // order so a concurrent invite/join into the personal org cannot race purge.
  const organizationIds = Array.from(
    new Set([
      input.defaultOrganizationId,
      ...activeOrgRows.map((row) => row.organizationId),
    ]),
  ).sort();

  const locked = new Set<string>();
  for (const organizationId of organizationIds) {
    if (
      await lockOrganizationReadModelHeadForUpdateInTransaction(
        tx,
        organizationId,
      )
    ) {
      locked.add(organizationId);
    }
  }
  return locked;
}

async function lockUserDeletionDependencies(
  tx: DatabaseTransaction,
  input: {
    readonly defaultOrganizationId: string;
    readonly userId: string;
  },
): Promise<ReadonlySet<string>> {
  const lockedHeadOrganizationIds = await lockAccountDeletionOrganizationHeads(
    tx,
    input,
  );
  // Serialize with concurrent device-chain commits before scrubbing envelopes.
  await lockUserDeviceChain(tx, input.userId);
  // Lock the personal org billing row to serialize with concurrent Stripe
  // checkout reservations and webhook seat bindings before verifying snapshot.
  await tx
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, input.defaultOrganizationId))
    .limit(1)
    .for("update");
  return lockedHeadOrganizationIds;
}

async function commitAccountDeletionInTransaction(
  tx: DatabaseTransaction,
  input: {
    readonly acknowledgeActiveNativeSubscription: boolean;
    readonly expectedStripeSnapshot: AccountDeletionStripeSnapshot;
    readonly now: Date;
    readonly sourceIpAddress: string | null;
    readonly stripe?: StripeApiDeps | undefined;
    readonly stripeCheckedBeforeCommit: boolean;
    readonly userId: string;
  },
): Promise<AccountDeletionCommitResult> {
  // Global lock order: users -> organization_read_model_heads ->
  // lockUserDeviceChain -> organization_billing.
  const [user] = await tx
    .select({
      defaultOrganizationId: users.defaultOrganizationId,
      deletedAt: users.deletedAt,
      id: users.id,
      isRoot: holdsRootSql(users.id),
    })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1)
    .for("update");
  if (!user) {
    throw new Error("Authenticated user not found during account deletion");
  }

  if (user.deletedAt !== null) {
    const [billing] = await tx
      .select({ status: organizationBilling.status })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, user.defaultOrganizationId))
      .limit(1);
    return {
      alreadyDeleted: true,
      alreadyPurged: billing?.status === "purged",
      deletedAt: user.deletedAt,
      disabledSharedOrganizationIds: [],
      personalOrganizationId: user.defaultOrganizationId,
      purgingSharedOrganizationIds: [],
    };
  }

  if (user.isRoot) {
    throw new AccountDeletionError(
      "Platform operators must leave the operator organization's Admins group before deleting their account",
      409,
      ACCOUNT_DELETE_ERROR_CODES.rootForbidden,
    );
  }

  const lockedHeadOrganizationIds = await lockUserDeletionDependencies(tx, {
    defaultOrganizationId: user.defaultOrganizationId,
    userId: input.userId,
  });
  const preflight = await evaluateAccountDeletionPreflight(tx, {
    now: input.now,
    stripe: input.stripe,
    userId: input.userId,
  });
  if (!preflight) {
    throw new Error("Authenticated user not found during account deletion");
  }
  assertAccountDeletionEligible(
    preflight,
    input.acknowledgeActiveNativeSubscription,
  );
  assertStripeSnapshotMatchesBeforeCommit({
    expectedStripeSnapshot: input.expectedStripeSnapshot,
    preflight,
    stripeCheckedBeforeCommit: input.stripeCheckedBeforeCommit,
  });

  // Tombstone `users.deletedAt` first so shared-org seat reconciliation sees
  // the user as deleted and immediately promotes waiting members.
  await scrubUserRecordsAndSchedulePurge({
    defaultOrganizationId: user.defaultOrganizationId,
    now: input.now,
    purgingSharedOrganizationIds: preflight.purgingSharedOrganizationIds,
    sourceIpAddress: input.sourceIpAddress,
    tx,
    userId: input.userId,
  });
  const disabledSharedOrganizationIds =
    await disableSharedOrganizationsAndReconcileSeats({
      lockedHeadOrganizationIds,
      now: input.now,
      organizationIds: preflight.status.leavingSharedOrganizationIds,
      purgingSharedOrganizationIds: new Set(
        preflight.purgingSharedOrganizationIds,
      ),
      tx,
      userId: input.userId,
    });

  return {
    alreadyDeleted: false,
    alreadyPurged: preflight.personalBillingStatus === "purged",
    deletedAt: input.now,
    disabledSharedOrganizationIds,
    personalOrganizationId: user.defaultOrganizationId,
    purgingSharedOrganizationIds: preflight.purgingSharedOrganizationIds,
  };
}

/**
 * Atomically tombstones `userId`, disables non-blocking shared organization
 * memberships and reconciles their seats, scrubs private user-scoped state
 * while preserving signing public keys, records the `auth.account.delete`
 * audit row, and marks the personal organization (and any sole-member unbilled
 * shared organizations) immediately eligible for purge.
 */
export function commitAccountDeletionWorkflow(
  db: ApiDatabase,
  input: {
    readonly acknowledgeActiveNativeSubscription: boolean;
    readonly expectedStripeSnapshot: AccountDeletionStripeSnapshot;
    readonly now: Date;
    readonly sourceIpAddress: string | null;
    readonly stripe?: StripeApiDeps | undefined;
    readonly stripeCheckedBeforeCommit: boolean;
    readonly userId: string;
  },
): Promise<AccountDeletionCommitResult> {
  return db.transaction((tx) => commitAccountDeletionInTransaction(tx, input));
}
