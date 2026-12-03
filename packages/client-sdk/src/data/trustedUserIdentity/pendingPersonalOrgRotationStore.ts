import { and, eq, lte, sql } from "drizzle-orm";
import {
  pendingPersonalOrgRotations,
  userDeviceEnrollmentTables,
} from "../sqlite/schema/userDeviceEnrollmentSchema";
import { getClientSQLitePersistenceRuntime } from "../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../sqlite/sqlSchema";

export interface PendingPersonalOrgRotationScope {
  readonly identityTrustDomain: string;
  readonly userId: string;
}

function scopeFilter(scope: PendingPersonalOrgRotationScope) {
  return and(
    eq(
      pendingPersonalOrgRotations.identityTrustDomain,
      scope.identityTrustDomain,
    ),
    eq(pendingPersonalOrgRotations.userId, scope.userId),
  );
}

/**
 * Records that the user's personal organization keys still need to be rotated
 * to at least `targetKeyEpoch` after removing a device. Keeps the highest
 * pending epoch so a concurrent older failure never downgrades a newer one.
 */
export async function markPendingPersonalOrgRotation(
  execSql: ExecSql,
  scope: PendingPersonalOrgRotationScope,
  targetKeyEpoch: number,
): Promise<void> {
  await ensureSqlTables(execSql, userDeviceEnrollmentTables);
  await runSerializedSqlMutation(execSql, async () => {
    const db = getClientSQLitePersistenceRuntime(execSql).db;
    const now = new Date().toISOString();
    await db
      .insert(pendingPersonalOrgRotations)
      .values({
        identityTrustDomain: scope.identityTrustDomain,
        targetKeyEpoch,
        updatedAt: now,
        userId: scope.userId,
      })
      .onConflictDoUpdate({
        set: {
          targetKeyEpoch: sql`MAX(${pendingPersonalOrgRotations.targetKeyEpoch}, ${targetKeyEpoch})`,
          updatedAt: now,
        },
        target: [
          pendingPersonalOrgRotations.identityTrustDomain,
          pendingPersonalOrgRotations.userId,
        ],
      });
  });
}

/** Returns the target key epoch awaiting personal-org rotation, or null. */
export async function loadPendingPersonalOrgRotation(
  execSql: ExecSql,
  scope: PendingPersonalOrgRotationScope,
): Promise<number | null> {
  await ensureSqlTables(execSql, userDeviceEnrollmentTables);
  const db = getClientSQLitePersistenceRuntime(execSql).db;
  const rows = await db
    .select({ targetKeyEpoch: pendingPersonalOrgRotations.targetKeyEpoch })
    .from(pendingPersonalOrgRotations)
    .where(scopeFilter(scope))
    .limit(1);
  return rows[0]?.targetKeyEpoch ?? null;
}

/**
 * Clears a pending personal-org rotation marker once rotation has succeeded
 * at `rotatedKeyEpoch`. Leaves the marker intact if a newer device removal
 * already recorded a higher target epoch.
 */
export async function clearPendingPersonalOrgRotation(
  execSql: ExecSql,
  scope: PendingPersonalOrgRotationScope,
  rotatedKeyEpoch: number,
): Promise<void> {
  await ensureSqlTables(execSql, userDeviceEnrollmentTables);
  await runSerializedSqlMutation(execSql, async () => {
    const db = getClientSQLitePersistenceRuntime(execSql).db;
    await db
      .delete(pendingPersonalOrgRotations)
      .where(
        and(
          scopeFilter(scope),
          lte(pendingPersonalOrgRotations.targetKeyEpoch, rotatedKeyEpoch),
        ),
      );
  });
}
