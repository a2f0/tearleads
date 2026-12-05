import {
  type ApiDatabase,
  createDefaultManagedApiDatabase,
} from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationReadModelHeads,
  organizations,
  principalMembershipProjection,
  principalStates,
  rootAuditEvents,
  users,
} from "@tearleads/api-shared/schema";
import { and, asc, eq, isNull } from "drizzle-orm";

export const NOW = new Date("2026-12-05T12:00:00.000Z");

export async function withDatabase(run: (db: ApiDatabase) => Promise<void>) {
  const managed = createDefaultManagedApiDatabase({ API_DATABASE: "memory" });
  try {
    await managed.migrate();
    await run(managed.db);
  } finally {
    await managed.close();
  }
}

/** Stores a signed group state's projection; only its columns matter here. */
async function insertGroupState(
  db: ApiDatabase,
  groupId: string,
  version: number,
  members: ReadonlyArray<{
    readonly role: "admin" | "member";
    readonly userId: string;
  }>,
): Promise<void> {
  const stateHash = `state-${groupId}-${version}`;
  await db.insert(principalStates).values({
    containerGrants: [],
    encapsulationPublicKey: "a2V5",
    grantCount: 0,
    grantRoot: "root",
    keyEpoch: version,
    keyFingerprint: "fingerprint",
    memberCount: members.length,
    memberEnvelopesRoot: "root",
    membershipMode: "projection",
    membershipRoot: "root",
    payloadCiphertextHash: "hash",
    principalId: groupId,
    principalType: "group",
    projectionRoot: "root",
    signature: "signature",
    signedAt: NOW,
    signerDeviceId: "device",
    signerUserId: crypto.randomUUID(),
    signerUserKeyFingerprint: "fingerprint",
    stateHash,
    version,
  });
  for (const { role, userId } of members) {
    await db.insert(principalMembershipProjection).values({
      identityBundleFingerprint: "fingerprint",
      principalId: groupId,
      principalType: "group",
      role,
      stateHash,
      userId,
    });
  }
}

/**
 * An organization that has not started a trial, with groups at their current
 * signed states: `adminIds` administer it (and are members), `memberIds` are
 * members only, and `formerAdminIds` were administrators at an earlier state.
 */
export async function insertOrganization(
  db: ApiDatabase,
  input: {
    readonly adminIds?: readonly string[];
    readonly billing?: Partial<typeof organizationBilling.$inferInsert>;
    readonly formerAdminIds?: readonly string[];
    readonly memberIds?: readonly string[];
  } = {},
): Promise<string> {
  const organizationId = crypto.randomUUID();
  const adminGroupId = crypto.randomUUID();
  const memberGroupId = crypto.randomUUID();
  await db.insert(organizations).values({
    adminGroupId,
    id: organizationId,
    memberGroupId,
    rootContainerId: crypto.randomUUID(),
  });
  await db.insert(organizationReadModelHeads).values({ organizationId });
  await db
    .insert(organizationBilling)
    .values({ organizationId, status: "local", ...input.billing });
  const adminIds = input.adminIds ?? [];
  const admins = adminIds.map((userId) => ({ role: "admin" as const, userId }));
  if (input.formerAdminIds) {
    await insertGroupState(db, adminGroupId, 1, [
      ...admins,
      ...input.formerAdminIds.map((userId) => ({
        role: "admin" as const,
        userId,
      })),
    ]);
  }
  if (adminIds.length > 0 || input.formerAdminIds) {
    await insertGroupState(db, adminGroupId, 2, admins);
  }
  const members = [...adminIds, ...(input.memberIds ?? [])];
  if (members.length > 0) {
    await insertGroupState(
      db,
      memberGroupId,
      1,
      members.map((userId) => ({ role: "member" as const, userId })),
    );
  }
  return organizationId;
}

export async function insertUser(
  db: ApiDatabase,
  defaultOrganizationId: string = crypto.randomUUID(),
): Promise<string> {
  const [user] = await db
    .insert(users)
    .values({
      defaultOrganizationId,
      encapsulationKeyFingerprint: crypto.randomUUID(),
      encapsulationPublicKey: "a2V5",
      fingerprint: crypto.randomUUID(),
      signingPublicKey: "a2V5",
    })
    .returning({ id: users.id });
  if (!user) throw new Error("expected inserted user");
  return user.id;
}

export function readAudit(db: ApiDatabase) {
  return db
    .select({
      action: rootAuditEvents.action,
      actorUserId: rootAuditEvents.actorUserId,
      targetOrganizationId: rootAuditEvents.targetOrganizationId,
      targetUserId: rootAuditEvents.targetUserId,
    })
    .from(rootAuditEvents)
    .orderBy(asc(rootAuditEvents.action), asc(rootAuditEvents.targetUserId));
}

/** The id of the designation recorded for `organizationId`. */
export async function readDesignationId(
  db: ApiDatabase,
  organizationId: string,
): Promise<string> {
  const [row] = await db
    .select({ id: rootAuditEvents.id })
    .from(rootAuditEvents)
    .where(
      and(
        eq(rootAuditEvents.action, "root.operatorOrganization.designate"),
        eq(rootAuditEvents.targetOrganizationId, organizationId),
      ),
    )
    .limit(1);
  if (!row) throw new Error(`expected a designation of ${organizationId}`);
  return row.id;
}

export async function readBilling(db: ApiDatabase, organizationId: string) {
  const [row] = await db
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      disabledAt: organizationBilling.disabledAt,
      purgeAfter: organizationBilling.purgeAfter,
      seatCount: organizationBilling.seatCount,
      seatPeriodKey: organizationBilling.seatPeriodKey,
      status: organizationBilling.status,
      trialEndsAt: organizationBilling.trialEndsAt,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  return row;
}

export async function readDesignatedId(db: ApiDatabase) {
  const rows = await db
    .select({ organizationId: operatorOrganization.organizationId })
    .from(operatorOrganization);
  return rows.map((row) => row.organizationId);
}

export async function readOpenSeatUserIds(
  db: ApiDatabase,
  organizationId: string,
): Promise<string[]> {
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
