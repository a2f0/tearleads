import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { userDevices, users } from "@tearleads/api-shared/schema";
import { and, eq, isNull, or, type SQL, sql } from "drizzle-orm";

/**
 * The user a sign-in key belongs to: the one whose root signing key it is, or
 * the one whose device chain holds it on an active device (#3503). A signing
 * key names one root identity or one device, so at most one user matches. A
 * removed device's key matches nobody, which is what stops it signing in.
 *
 * Both arms read an index: users by fingerprint, devices by signing key.
 */
export function signInKeyOwner(
  executor: DatabaseSession,
  fingerprint: string,
): SQL {
  const condition = or(
    eq(users.fingerprint, fingerprint),
    // A scalar subquery, so the planner reads users by primary key for this
    // arm. The unique index on device signing keys makes it one row at most.
    eq(
      users.id,
      sql`(${executor
        .select({ userId: userDevices.userId })
        .from(userDevices)
        .where(
          and(
            eq(userDevices.signingKeyFingerprint, fingerprint),
            isNull(userDevices.removedVersion),
          ),
        )
        .limit(1)})`,
    ),
  );
  if (!condition) throw new Error("A sign-in key condition has two arms");
  return condition;
}
