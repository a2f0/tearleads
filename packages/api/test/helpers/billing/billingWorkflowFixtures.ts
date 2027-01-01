import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingStripeSeats,
  organizations,
  principalMembershipProjection,
  principalStates,
  revenuecatWebhookEvents,
  users,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { and, eq, isNull } from "drizzle-orm";
import invariant from "invariant";
import { reconcileOrganizationBillingSeats } from "../../../src/workflows/billing/organizationSeats";
import { setTestOrganizationBillingLocal } from "../organizations/organizationBilling";
import { registerAndAuthenticateWithOrganization } from "../registerUser";

/** Registers an organization whose billing row holds its provisioned free trial. */
export async function registerTrialOrganization(): Promise<{
  readonly expiredAt: Date;
  readonly organizationId: string;
}> {
  const organizationId = await registerAndAuthenticateWithOrganization(
    createTestUser(),
  );
  const [trial] = await db
    .select({ trialEndsAt: organizationBilling.trialEndsAt })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  invariant(trial?.trialEndsAt, "expected provisioned trial");
  return {
    expiredAt: new Date(trial.trialEndsAt.getTime() + 1),
    organizationId,
  };
}

/** Registers a personal organization whose billing row starts in `local` state. */
export async function registerLocalPersonalOrg(): Promise<{
  readonly organizationId: string;
  readonly user: TestUser;
}> {
  const user = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(user);
  await setTestOrganizationBillingLocal(organizationId);
  return { organizationId, user };
}

/** Registers a personal org and a replacement org linked through a `purged` row. */
export async function seedPurgedPersonalOrgReplacement(): Promise<{
  readonly purged: { readonly organizationId: string; readonly user: TestUser };
  readonly replacement: {
    readonly organizationId: string;
    readonly user: TestUser;
  };
}> {
  const purged = await registerLocalPersonalOrg();
  const replacement = await registerLocalPersonalOrg();
  await db
    .update(users)
    .set({ defaultOrganizationId: purged.organizationId })
    .where(eq(users.id, replacement.user.userId));
  await db
    .update(organizationBilling)
    .set({
      replacementOrganizationId: replacement.organizationId,
      status: "purged",
    })
    .where(eq(organizationBilling.organizationId, purged.organizationId));
  return { purged, replacement };
}

/** Inserts a standalone synthetic active `organizationBilling` row. */
export async function createActiveBillingRow(
  input: {
    readonly providerCustomerId?: string;
    readonly providerSubscriptionId?: string;
  } = {},
): Promise<string> {
  const organizationId = crypto.randomUUID();
  await db.insert(organizationBilling).values({
    organizationId,
    ...input,
    status: "active",
  });
  return organizationId;
}

export async function readBillingStatusValue(
  organizationId: string,
): Promise<string> {
  const [billing] = await db
    .select({ status: organizationBilling.status })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  return billing?.status ?? "missing";
}

export async function replaceStripeSeatBinding(
  organizationId: string,
  values: Omit<
    typeof organizationBillingStripeSeats.$inferInsert,
    "organizationId"
  >,
): Promise<void> {
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    ...values,
  });
}

export async function seedStripeBillingAndSeats(input: {
  readonly organizationId: string;
  readonly billing: Partial<typeof organizationBilling.$inferInsert>;
  readonly seats: Omit<
    typeof organizationBillingStripeSeats.$inferInsert,
    "organizationId"
  >;
}): Promise<void> {
  await db
    .update(organizationBilling)
    .set(input.billing)
    .where(eq(organizationBilling.organizationId, input.organizationId));
  await replaceStripeSeatBinding(input.organizationId, input.seats);
}

export async function expectWebhookEventUnclaimed(
  eventId: string,
): Promise<void> {
  const [claimed] = await db
    .select({ id: revenuecatWebhookEvents.id })
    .from(revenuecatWebhookEvents)
    .where(eq(revenuecatWebhookEvents.eventId, eventId));
  expect(claimed).toBeUndefined();
}

export async function readOpenSeatAssignmentUserIds(
  organizationId: string,
): Promise<string[]> {
  const openInOrg = and(
    eq(organizationBillingSeatAssignments.organizationId, organizationId),
    isNull(organizationBillingSeatAssignments.releasedAt),
  );
  const rows = await db
    .select({ userId: organizationBillingSeatAssignments.userId })
    .from(organizationBillingSeatAssignments)
    .where(openInOrg);
  return rows.map((row) => row.userId).sort();
}

export async function readOrganizationSeatCount(
  organizationId: string,
): Promise<number> {
  const [billing] = await db
    .select({ seatCount: organizationBilling.seatCount })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  if (!billing) {
    throw new Error("expected billing row");
  }
  return billing.seatCount;
}

export async function createSyntheticBillableOrg(
  billing: Omit<typeof organizationBilling.$inferInsert, "organizationId">,
): Promise<{
  readonly adminGroupId: string;
  readonly memberGroupId: string;
  readonly organizationId: string;
}> {
  const organizationId = crypto.randomUUID();
  const adminGroupId = crypto.randomUUID();
  const memberGroupId = crypto.randomUUID();
  await db.insert(organizations).values({
    id: organizationId,
    adminGroupId,
    memberGroupId,
    rootContainerId: crypto.randomUUID(),
  });
  await db.insert(organizationBilling).values({
    organizationId,
    ...billing,
  });
  return { adminGroupId, memberGroupId, organizationId };
}

export async function seedSyntheticGroupState(input: {
  readonly groupId: string;
  readonly signedAt: Date;
  readonly signerUserId: string;
  readonly stateHash: string;
  readonly userIds: readonly string[];
  readonly version?: number;
}): Promise<void> {
  const version = input.version ?? 1;
  const tag = (prefix: string) => `${prefix}-${input.stateHash}`;
  await db.insert(principalStates).values({
    principalType: "group",
    principalId: input.groupId,
    version,
    // Placeholder prevStateHash (not read by seat reconciliation).
    prevStateHash: version === 1 ? null : `state-${version - 1}`,
    keyEpoch: 1,
    encapsulationPublicKey: "encapsulation-public-key",
    keyFingerprint: "key-fingerprint",
    membershipMode: "projection",
    membershipRoot: tag("membership-root"),
    memberEnvelopesRoot: tag("member-envelopes-root"),
    projectionRoot: tag("projection-root"),
    grantRoot: tag("grant-root"),
    payloadCiphertextHash: tag("payload-ciphertext-hash"),
    memberCount: input.userIds.length,
    grantCount: 0,
    containerGrants: [],
    stateHash: input.stateHash,
    signedAt: input.signedAt,
    signerDeviceId: "root",
    signerUserId: input.signerUserId,
    signerUserKeyFingerprint: "signer-key-fingerprint",
    signature: tag("signature"),
  });

  if (input.userIds.length === 0) {
    return;
  }
  await db.insert(principalMembershipProjection).values(
    input.userIds.map((userId) => ({
      principalType: "group" as const,
      principalId: input.groupId,
      stateHash: input.stateHash,
      userId,
      identityBundleFingerprint: `unverified-seat-fixture-${userId}`,
      role: "member" as const,
    })),
  );
}

export async function seedAndReconcileMemberGroup(input: {
  readonly groupId: string;
  readonly now: Date;
  readonly organizationId: string;
  readonly signedAt?: Date;
  readonly signerUserId: string;
  readonly stateHash: string;
  readonly userIds: readonly string[];
  readonly version: number;
}): Promise<void> {
  await seedSyntheticGroupState({
    groupId: input.groupId,
    signedAt: input.signedAt ?? input.now,
    signerUserId: input.signerUserId,
    stateHash: input.stateHash,
    userIds: input.userIds,
    version: input.version,
  });
  await reconcileOrganizationBillingSeats({
    executor: db,
    now: input.now,
    organizationId: input.organizationId,
    source: { sourceId: input.stateHash, sourceType: "principal_state" },
  });
}
