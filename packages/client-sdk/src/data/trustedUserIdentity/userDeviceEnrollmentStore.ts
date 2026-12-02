import type {
  EncapsulationKeyPair,
  SigningKeyPair,
  UserDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { and, eq } from "drizzle-orm";
import {
  userDeviceEnrollments,
  userDeviceEnrollmentTables,
} from "../sqlite/schema/userDeviceEnrollmentSchema";
import { getClientSQLitePersistenceRuntime } from "../sqlite/sqlitePersistenceRuntime";
import { excludedValue } from "../sqlite/sqliteUpsert";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../sqlite/sqlSchema";

export type UserDeviceEnrollmentStatus = "enrolled" | "pending" | "removed";

/** This install's device keys and what it has unwrapped with them. */
export interface UserDeviceEnrollment {
  readonly status: UserDeviceEnrollmentStatus;
  readonly deviceId: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly encapsulationKeyPair: EncapsulationKeyPair;
  /** Every key epoch's secret, oldest first. */
  readonly keyEpochSecrets: readonly Uint8Array[];
  /**
   * The last state of the user's own chain this device verified, or null for
   * a pending enrollment made before the user had a chain.
   */
  readonly checkpoint: UserDeviceStateCheckpoint | null;
}

interface EnrollmentScope {
  readonly identityTrustDomain: string;
  readonly userId: string;
}

function scopeFilter(scope: EnrollmentScope) {
  return and(
    eq(userDeviceEnrollments.identityTrustDomain, scope.identityTrustDomain),
    eq(userDeviceEnrollments.userId, scope.userId),
  );
}

function readSecrets(value: string): Uint8Array[] {
  const parsed: unknown = JSON.parse(value);
  if (
    !Array.isArray(parsed) ||
    parsed.some((secret) => typeof secret !== "string")
  ) {
    throw new Error("Stored device enrollment is unreadable");
  }
  return parsed.map((secret: string) => base64ToBytes(secret));
}

export async function loadUserDeviceEnrollment(
  execSql: ExecSql,
  scope: EnrollmentScope,
): Promise<UserDeviceEnrollment | null> {
  await ensureSqlTables(execSql, userDeviceEnrollmentTables);
  const [row] = await getClientSQLitePersistenceRuntime(execSql)
    .db.select()
    .from(userDeviceEnrollments)
    .where(
      and(
        eq(
          userDeviceEnrollments.identityTrustDomain,
          scope.identityTrustDomain,
        ),
        eq(userDeviceEnrollments.userId, scope.userId),
      ),
    )
    .limit(1);
  if (!row) return null;
  if (
    row.status !== "enrolled" &&
    row.status !== "pending" &&
    row.status !== "removed"
  ) {
    throw new Error("Stored device enrollment is unreadable");
  }
  return {
    status: row.status,
    deviceId: row.deviceId,
    signingKeyPair: {
      signingPublicKey: base64ToBytes(row.signingPublicKey),
      signingPrivateKey: base64ToBytes(row.signingPrivateKey),
    },
    encapsulationKeyPair: {
      publicKey: base64ToBytes(row.encapsulationPublicKey),
      secretKey: base64ToBytes(row.encapsulationSecretKey),
    },
    keyEpochSecrets: readSecrets(row.keyEpochSecrets),
    checkpoint:
      row.chainVersion === 0
        ? null
        : {
            userId: scope.userId,
            version: row.chainVersion,
            stateHash: row.chainStateHash,
          },
  };
}

/** Another writer changed the stored enrollment; the caller reloads it. */
export class UserDeviceEnrollmentConflictError extends Error {
  constructor() {
    super("The stored device enrollment changed underneath this sign-in");
    this.name = "UserDeviceEnrollmentConflictError";
  }
}

/**
 * Whether `next` may replace `stored`. An install has one device identity:
 * once a row exists its device id is fixed, a removal is final, and the chain
 * checkpoint never moves back. Two tabs signing in at once therefore cannot
 * overwrite each other's keys or bring a removed install back.
 */
export function mayReplaceUserDeviceEnrollment(
  stored: {
    readonly status: string;
    readonly deviceId: string;
    readonly chainVersion: number;
  } | null,
  next: {
    readonly deviceId: string;
    readonly chainVersion: number;
  },
): boolean {
  if (!stored) return true;
  return (
    stored.status !== "removed" &&
    stored.deviceId === next.deviceId &&
    stored.chainVersion <= next.chainVersion
  );
}

/**
 * Stores the enrollment for a user on this install, replacing an earlier one.
 * `assertCurrent` runs inside the write transaction, so an enrollment computed
 * for a sign-in that has since ended is never stored.
 */
export async function saveUserDeviceEnrollment(
  execSql: ExecSql,
  scope: EnrollmentScope,
  enrollment: UserDeviceEnrollment,
  assertCurrent: () => void,
): Promise<void> {
  const values = {
    identityTrustDomain: scope.identityTrustDomain,
    userId: scope.userId,
    status: enrollment.status,
    deviceId: enrollment.deviceId,
    signingPublicKey: bytesToBase64(enrollment.signingKeyPair.signingPublicKey),
    signingPrivateKey: bytesToBase64(
      enrollment.signingKeyPair.signingPrivateKey,
    ),
    encapsulationPublicKey: bytesToBase64(
      enrollment.encapsulationKeyPair.publicKey,
    ),
    encapsulationSecretKey: bytesToBase64(
      enrollment.encapsulationKeyPair.secretKey,
    ),
    keyEpochSecrets: JSON.stringify(
      enrollment.keyEpochSecrets.map((secret) => bytesToBase64(secret)),
    ),
    chainVersion: enrollment.checkpoint?.version ?? 0,
    chainStateHash: enrollment.checkpoint?.stateHash ?? "",
    updatedAt: new Date().toISOString(),
  };
  await runSerializedSqlMutation(execSql, async (locked) => {
    await ensureSqlTables(locked, userDeviceEnrollmentTables);
    await getClientSQLitePersistenceRuntime(locked).transaction(async (tx) => {
      assertCurrent();
      const [existing] = await tx
        .select({
          chainVersion: userDeviceEnrollments.chainVersion,
          deviceId: userDeviceEnrollments.deviceId,
          status: userDeviceEnrollments.status,
        })
        .from(userDeviceEnrollments)
        .where(scopeFilter(scope))
        .limit(1);
      if (!mayReplaceUserDeviceEnrollment(existing ?? null, values)) {
        throw new UserDeviceEnrollmentConflictError();
      }
      await tx
        .insert(userDeviceEnrollments)
        .values(values)
        .onConflictDoUpdate({
          target: [
            userDeviceEnrollments.identityTrustDomain,
            userDeviceEnrollments.userId,
          ],
          set: {
            status: excludedValue(userDeviceEnrollments.status),
            deviceId: excludedValue(userDeviceEnrollments.deviceId),
            signingPublicKey: excludedValue(
              userDeviceEnrollments.signingPublicKey,
            ),
            signingPrivateKey: excludedValue(
              userDeviceEnrollments.signingPrivateKey,
            ),
            encapsulationPublicKey: excludedValue(
              userDeviceEnrollments.encapsulationPublicKey,
            ),
            encapsulationSecretKey: excludedValue(
              userDeviceEnrollments.encapsulationSecretKey,
            ),
            keyEpochSecrets: excludedValue(
              userDeviceEnrollments.keyEpochSecrets,
            ),
            chainVersion: excludedValue(userDeviceEnrollments.chainVersion),
            chainStateHash: excludedValue(userDeviceEnrollments.chainStateHash),
            updatedAt: excludedValue(userDeviceEnrollments.updatedAt),
          },
        })
        .run();
    });
  });
}

/**
 * Records that the chain no longer names this install and erases what the
 * install held: its private keys and every key epoch secret. The row stays,
 * so a later sign-in does not mistake a removed install for a new one.
 */
export async function eraseRemovedUserDeviceEnrollment(
  execSql: ExecSql,
  scope: EnrollmentScope & { readonly deviceId: string },
  assertCurrent: () => void,
): Promise<void> {
  await runSerializedSqlMutation(execSql, async (locked) => {
    await ensureSqlTables(locked, userDeviceEnrollmentTables);
    await getClientSQLitePersistenceRuntime(locked).transaction(async (tx) => {
      assertCurrent();
      await tx
        .update(userDeviceEnrollments)
        .set({
          status: "removed",
          signingPrivateKey: "",
          encapsulationSecretKey: "",
          keyEpochSecrets: "[]",
          updatedAt: new Date().toISOString(),
        })
        .where(
          and(
            scopeFilter(scope),
            eq(userDeviceEnrollments.deviceId, scope.deviceId),
          ),
        )
        .run();
    });
  });
}
