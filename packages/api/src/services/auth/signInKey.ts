import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { userDevices, users } from "@tearleads/api-shared/schema";
import { and, eq, inArray, isNull, or, type SQL } from "drizzle-orm";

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
    inArray(
      users.id,
      executor
        .select({ userId: userDevices.userId })
        .from(userDevices)
        .where(
          and(
            eq(userDevices.signingKeyFingerprint, fingerprint),
            isNull(userDevices.removedVersion),
          ),
        ),
    ),
  );
  if (!condition) throw new Error("A sign-in key condition has two arms");
  return condition;
}
