import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationRosterEntries,
  users,
} from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import { ACCOUNT_DELETE_ERROR_CODES } from "@tearleads/validators/response";
import { and, asc, eq, or } from "drizzle-orm";
import type { StripeApiDeps } from "../../../billing/stripeApi";
import { lockOrganizationReadModelHeadForUpdateInTransaction } from "../../organizations/readModelChanges";
import { holdsRootSql } from "../../root/operatorOrganization";
import { lockUserDeviceChain } from "../userDevices/store";
import {
  disableSharedOrganizationsAndReconcileSeats,
  scrubUserRecordsAndSchedulePurge,
} from "./commitScrub";
import {
  assertAccountDeletionEligible,
  evaluateAccountDeletionPreflight,
} from "./preflight";
import {
  type AccountDeletionCommitResult,
  AccountDeletionError,
  type AccountDeletionPreflightState,
  type AccountDeletionStripeTarget,
} from "./types";

const MAX_ORGANIZATION_HEAD_LOCK_ATTEMPTS = 5;

class AccountDeletionOrganizationHeadsChangedError extends Error {
  constructor(readonly organizationIds: readonly string[]) {
    super(
      "Active organization memberships changed while locking account deletion",
    );
    this.name = "AccountDeletionOrganizationHeadsChangedError";
  }
}

function stripeTargetsEqual(
  expected: AccountDeletionStripeTarget,
  actual: AccountDeletionStripeTarget,
): boolean {
  const expectedAttemptId =
    expected.snapshot.checkout.kind === "none"
      ? null
      : expected.snapshot.checkout.attemptId;
  const actualAttemptId =
    actual.snapshot.checkout.kind === "none"
      ? null
      : actual.snapshot.checkout.attemptId;
  return (
    expected.organizationId === actual.organizationId &&
    expected.isPersonal === actual.isPersonal &&
    expected.ownsSubscription === actual.ownsSubscription &&
    expected.snapshot.canCancelDirectly === actual.snapshot.canCancelDirectly &&
    expected.snapshot.checkout.kind === actual.snapshot.checkout.kind &&
    expectedAttemptId === actualAttemptId &&
    expected.snapshot.stripeCustomerId === actual.snapshot.stripeCustomerId &&
    expected.snapshot.stripeSubscriptionId ===
      actual.snapshot.stripeSubscriptionId
  );
}

function assertStripeTargetsMatchBeforeCommit(input: {
  readonly checkedStripeOrganizationIds: ReadonlySet<string>;
  readonly expectedStripeTargets: readonly AccountDeletionStripeTarget[];
  readonly preflight: AccountDeletionPreflightState;
}): void {
  const actual = input.preflight.stripeTargets;
  const expected = input.expectedStripeTargets;
  const lengthChanged = expected.length !== actual.length;
  const targetChanged =
    lengthChanged ||
    expected.some((item, index) => {
      const current = actual[index];
      return !current || !stripeTargetsEqual(item, current);
    });
  const uncheckedStripePresent = actual.some((target) => {
    const requiresCheck =
      target.snapshot.canCancelDirectly ||
      target.snapshot.checkout.kind === "pending" ||
      target.hasStripeSeatBinding;
    return (
      requiresCheck &&
      !input.checkedStripeOrganizationIds.has(target.organizationId)
    );
  });
  if (targetChanged || uncheckedStripePresent) {
    throw new AccountDeletionError(
      "Stripe billing state changed during account deletion; retry to cancel before deleting",
      502,
      ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
    );
  }
}

async function listActiveRosterOrganizationIds(
  tx: DatabaseTransaction,
  userId: string,
): Promise<string[]> {
  const rows = await tx
    .select({ organizationId: organizationRosterEntries.organizationId })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.userId, userId),
        eq(organizationRosterEntries.status, "active"),
      ),
    )
    .orderBy(asc(organizationRosterEntries.organizationId));
  return rows.map((row) => row.organizationId);
}

async function lockOrganizationHeadsInOrder(
  tx: DatabaseTransaction,
  organizationIds: readonly string[],
  attemptedOrganizationIds: Set<string>,
  lockedHeadOrganizationIds: Set<string>,
): Promise<void> {
  for (const organizationId of organizationIds) {
    attemptedOrganizationIds.add(organizationId);
    if (
      await lockOrganizationReadModelHeadForUpdateInTransaction(
        tx,
        organizationId,
      )
    ) {
      lockedHeadOrganizationIds.add(organizationId);
    }
  }
}

async function lockAccountDeletionOrganizationHeads(
  tx: DatabaseTransaction,
  input: {
    readonly defaultOrganizationId: string;
    readonly extraOrganizationIds: readonly string[];
    readonly userId: string;
  },
): Promise<{
  readonly attemptedOrganizationIds: ReadonlySet<string>;
  readonly lockedHeadOrganizationIds: ReadonlySet<string>;
}> {
  const initialActive = await listActiveRosterOrganizationIds(tx, input.userId);
  // Lock the personal org head alongside active shared orgs in canonical UUID
  // order so a concurrent invite/join into the personal org cannot race purge.
  const organizationIds = Array.from(
    new Set([
      input.defaultOrganizationId,
      ...input.extraOrganizationIds,
      ...initialActive,
    ]),
  ).sort(compareCanonicalStrings);

  const attemptedOrganizationIds = new Set<string>();
  const lockedHeadOrganizationIds = new Set<string>();
  await lockOrganizationHeadsInOrder(
    tx,
    organizationIds,
    attemptedOrganizationIds,
    lockedHeadOrganizationIds,
  );

  // Re-check active memberships after locking the initial set. Any org added
  // concurrently that sorts after all already-locked heads can be locked in
  // place in canonical order; an earlier-sorting org restarts the transaction
  // with the sorted union so canonical lock order is never violated.
  const afterLockActive = await listActiveRosterOrganizationIds(
    tx,
    input.userId,
  );
  const newlyDiscovered = afterLockActive
    .filter((id) => !attemptedOrganizationIds.has(id))
    .sort(compareCanonicalStrings);
  if (newlyDiscovered.length > 0) {
    const maxAttempted = organizationIds.at(-1);
    const earliestNew = newlyDiscovered[0];
    if (
      maxAttempted !== undefined &&
      earliestNew !== undefined &&
      compareCanonicalStrings(earliestNew, maxAttempted) <= 0
    ) {
      throw new AccountDeletionOrganizationHeadsChangedError([
        ...organizationIds,
        ...newlyDiscovered,
      ]);
    }
    await lockOrganizationHeadsInOrder(
      tx,
      newlyDiscovered,
      attemptedOrganizationIds,
      lockedHeadOrganizationIds,
    );
  }

  return { attemptedOrganizationIds, lockedHeadOrganizationIds };
}

async function lockOrganizationBillingRowsInOrder(
  tx: DatabaseTransaction,
  input: {
    readonly attemptedOrganizationIds: ReadonlySet<string>;
    readonly defaultOrganizationId: string;
    readonly expectedStripeTargets: readonly AccountDeletionStripeTarget[];
    readonly userId: string;
  },
): Promise<void> {
  const buyerBillingRows = await tx
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(
      or(
        eq(organizationBilling.organizationId, input.defaultOrganizationId),
        eq(organizationBilling.providerCustomerId, input.userId),
        eq(organizationBilling.checkoutAttemptUserId, input.userId),
      ),
    );
  const billingOrgIds = Array.from(
    new Set([
      input.defaultOrganizationId,
      ...input.attemptedOrganizationIds,
      ...input.expectedStripeTargets.map((target) => target.organizationId),
      ...buyerBillingRows.map((row) => row.organizationId),
    ]),
  ).sort(compareCanonicalStrings);
  // Lock every affected organization_billing row in canonical UUID order to
  // serialize with concurrent checkout reservations, webhooks, and seat syncs.
  for (const organizationId of billingOrgIds) {
    await tx
      .select({ organizationId: organizationBilling.organizationId })
      .from(organizationBilling)
      .where(eq(organizationBilling.organizationId, organizationId))
      .limit(1)
      .for("update");
  }
}

async function lockUserDeletionDependencies(
  tx: DatabaseTransaction,
  input: {
    readonly defaultOrganizationId: string;
    readonly expectedStripeTargets: readonly AccountDeletionStripeTarget[];
    readonly extraOrganizationIds: readonly string[];
    readonly userId: string;
  },
): Promise<{
  readonly attemptedOrganizationIds: ReadonlySet<string>;
  readonly lockedHeadOrganizationIds: ReadonlySet<string>;
}> {
  const heads = await lockAccountDeletionOrganizationHeads(tx, input);
  // Serialize with concurrent device-chain commits and enrollments before
  // scrubbing envelopes.
  await lockUserDeviceChain(tx, input.userId);
  // If another organization enrolled this user between locking heads and
  // acquiring the device-chain lock, roll back and retry with the sorted union
  // so every left organization's head is locked before `lockUserDeviceChain`.
  const postChainActive = await listActiveRosterOrganizationIds(
    tx,
    input.userId,
  );
  const missingAfterChain = postChainActive.filter(
    (id) => !heads.attemptedOrganizationIds.has(id),
  );
  if (missingAfterChain.length > 0) {
    throw new AccountDeletionOrganizationHeadsChangedError([
      ...heads.attemptedOrganizationIds,
      ...missingAfterChain,
    ]);
  }
  await lockOrganizationBillingRowsInOrder(tx, {
    attemptedOrganizationIds: heads.attemptedOrganizationIds,
    defaultOrganizationId: input.defaultOrganizationId,
    expectedStripeTargets: input.expectedStripeTargets,
    userId: input.userId,
  });
  return heads;
}

async function loadLockedUserForDeletion(
  tx: DatabaseTransaction,
  userId: string,
) {
  // Global lock order: users (FOR NO KEY UPDATE) ->
  // organization_read_model_heads -> lockUserDeviceChain ->
  // organization_billing. `FOR NO KEY UPDATE` still serializes deletion,
  // org creation, and suspension while letting concurrent `FOR KEY SHARE` FK
  // checks on `user_devices` / `user_device_states` finish without deadlocking.
  const [user] = await tx
    .select({
      defaultOrganizationId: users.defaultOrganizationId,
      deletedAt: users.deletedAt,
      id: users.id,
      isRoot: holdsRootSql(users.id),
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
    .for("no key update");
  if (!user) {
    throw new Error("Authenticated user not found during account deletion");
  }
  return user;
}

async function readAlreadyDeletedResult(
  tx: DatabaseTransaction,
  defaultOrganizationId: string,
  deletedAt: Date,
): Promise<AccountDeletionCommitResult> {
  const [billing] = await tx
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, defaultOrganizationId))
    .limit(1);
  return {
    alreadyDeleted: true,
    alreadyPurged: billing?.status === "purged",
    deletedAt,
    disabledSharedOrganizationIds: [],
    personalOrganizationId: defaultOrganizationId,
    purgingSharedOrganizationIds: [],
  };
}

async function commitAccountDeletionInTransaction(
  tx: DatabaseTransaction,
  input: {
    readonly acknowledgeActiveNativeSubscription: boolean;
    readonly checkedStripeOrganizationIds: ReadonlySet<string>;
    readonly expectedStripeTargets: readonly AccountDeletionStripeTarget[];
    readonly extraOrganizationIds: readonly string[];
    readonly now: Date;
    readonly sourceIpAddress: string | null;
    readonly stripe?: StripeApiDeps | undefined;
    readonly userId: string;
  },
): Promise<AccountDeletionCommitResult> {
  const user = await loadLockedUserForDeletion(tx, input.userId);
  if (user.deletedAt !== null) {
    return readAlreadyDeletedResult(
      tx,
      user.defaultOrganizationId,
      user.deletedAt,
    );
  }
  if (user.isRoot) {
    throw new AccountDeletionError(
      "Platform operators must leave the operator organization's Admins group before deleting their account",
      409,
      ACCOUNT_DELETE_ERROR_CODES.rootForbidden,
    );
  }

  const { attemptedOrganizationIds, lockedHeadOrganizationIds } =
    await lockUserDeletionDependencies(tx, {
      defaultOrganizationId: user.defaultOrganizationId,
      expectedStripeTargets: input.expectedStripeTargets,
      extraOrganizationIds: input.extraOrganizationIds,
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
  const unlockedLeaving = [
    ...preflight.status.leavingSharedOrganizationIds,
    ...preflight.purgingSharedOrganizationIds,
  ].filter((id) => !attemptedOrganizationIds.has(id));
  if (unlockedLeaving.length > 0) {
    throw new AccountDeletionOrganizationHeadsChangedError([
      ...attemptedOrganizationIds,
      ...unlockedLeaving,
    ]);
  }
  assertAccountDeletionEligible(
    preflight,
    input.acknowledgeActiveNativeSubscription,
  );
  assertStripeTargetsMatchBeforeCommit({
    checkedStripeOrganizationIds: input.checkedStripeOrganizationIds,
    expectedStripeTargets: input.expectedStripeTargets,
    preflight,
  });

  // Tombstone `users.deletedAt` first so shared-org seat reconciliation sees
  // the user as deleted and immediately promotes waiting members.
  await scrubUserRecordsAndSchedulePurge({
    buyerSharedOrganizationIds: preflight.stripeTargets
      .filter((target) => !target.isPersonal)
      .map((target) => target.organizationId),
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
export async function commitAccountDeletionWorkflow(
  db: ApiDatabase,
  input: {
    readonly acknowledgeActiveNativeSubscription: boolean;
    readonly checkedStripeOrganizationIds: ReadonlySet<string>;
    readonly expectedStripeTargets: readonly AccountDeletionStripeTarget[];
    readonly now: Date;
    readonly sourceIpAddress: string | null;
    readonly stripe?: StripeApiDeps | undefined;
    readonly userId: string;
  },
): Promise<AccountDeletionCommitResult> {
  let extraOrganizationIds: readonly string[] = [];
  for (
    let attempt = 0;
    attempt < MAX_ORGANIZATION_HEAD_LOCK_ATTEMPTS;
    attempt += 1
  ) {
    try {
      return await db.transaction((tx) =>
        commitAccountDeletionInTransaction(tx, {
          ...input,
          extraOrganizationIds,
        }),
      );
    } catch (error) {
      if (
        error instanceof AccountDeletionOrganizationHeadsChangedError &&
        attempt + 1 < MAX_ORGANIZATION_HEAD_LOCK_ATTEMPTS
      ) {
        extraOrganizationIds = error.organizationIds;
        continue;
      }
      throw error;
    }
  }
  throw new Error(
    "Active organization memberships changed repeatedly during account deletion",
  );
}
