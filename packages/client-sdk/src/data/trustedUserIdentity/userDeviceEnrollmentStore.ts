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

/** This install's device keys and what it has unwrapped with them. */
export interface UserDeviceEnrollment {
  readonly deviceId: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly encapsulationKeyPair: EncapsulationKeyPair;
  /** Every key epoch's secret, oldest first. */
  readonly keyEpochSecrets: readonly Uint8Array[];
  /** The last state of the user's own chain this device verified. */
  readonly checkpoint: UserDeviceStateCheckpoint;
}

interface EnrollmentScope {
  readonly identityTrustDomain: string;
  readonly userId: string;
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
  return {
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
    checkpoint: {
      userId: scope.userId,
      version: row.chainVersion,
      stateHash: row.chainStateHash,
    },
  };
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
    chainVersion: enrollment.checkpoint.version,
    chainStateHash: enrollment.checkpoint.stateHash,
    updatedAt: new Date().toISOString(),
  };
  await runSerializedSqlMutation(execSql, async (locked) => {
    await ensureSqlTables(locked, userDeviceEnrollmentTables);
    await getClientSQLitePersistenceRuntime(locked).transaction(async (tx) => {
      assertCurrent();
      await tx
        .insert(userDeviceEnrollments)
        .values(values)
        .onConflictDoUpdate({
          target: [
            userDeviceEnrollments.identityTrustDomain,
            userDeviceEnrollments.userId,
          ],
          set: {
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
