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
import { registerClientSQLiteCommitGuard } from "../sqlite/sqliteCommitGuards";
import { getClientSQLitePersistenceRuntime } from "../sqlite/sqlitePersistenceRuntime";
import { excludedValue } from "../sqlite/sqliteUpsert";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../sqlite/sqlSchema";

/** This install's own keys and the key epoch secrets it has unwrapped. */
interface HeldDeviceKeys {
  readonly deviceId: string;
  readonly signingKeyPair: SigningKeyPair;
  readonly encapsulationKeyPair: EncapsulationKeyPair;
  /** Every key epoch's secret, oldest first. */
  readonly keyEpochSecrets: readonly Uint8Array[];
}

/**
 * This install's place in its user's device chain, as one closed state:
 *
 * - `pending`: the keys exist and the state naming them may not have reached
 *   the server. `checkpoint` is the chain this install had verified when it
 *   made them, or null when the user had no chain.
 * - `enrolled`: the chain names the device. `checkpoint` is the last state of
 *   the chain this install verified, and `keyEpochSecrets` are the key epochs
 *   unwrapped at that state. Every writer moves the three together, so an
 *   install that is served the same head again holds all the head would give
 *   it.
 * - `removed`: the chain named the device and no longer does. Nothing is held
 *   but the device id, which keeps the install from enrolling again.
 */
export type UserDeviceEnrollment =
  | (HeldDeviceKeys & {
      readonly status: "pending";
      readonly checkpoint: UserDeviceStateCheckpoint | null;
    })
  | (HeldDeviceKeys & {
      readonly status: "enrolled";
      readonly checkpoint: UserDeviceStateCheckpoint;
    })
  | {
      readonly status: "removed";
      readonly deviceId: string;
      readonly chainVersion?: number | undefined;
    };

export type HeldUserDeviceEnrollment = Exclude<
  UserDeviceEnrollment,
  { status: "removed" }
>;

interface EnrollmentScope {
  readonly identityTrustDomain: string;
  readonly userId: string;
}

/** The stored fields a transition is decided on. */
interface EnrollmentPosition {
  readonly status: string;
  readonly deviceId: string;
  readonly chainVersion: number;
  readonly chainStateHash: string;
}

/** Another writer changed the stored enrollment; the caller reloads it. */
export class UserDeviceEnrollmentConflictError extends Error {
  constructor() {
    super("The stored device enrollment changed underneath this sign-in");
    this.name = "UserDeviceEnrollmentConflictError";
  }
}

/**
 * The one transition rule for a stored enrollment. An install has one device
 * identity, so the device id never changes; the status only moves forward
 * (`pending` to `enrolled`, either to `removed`, and nothing out of
 * `removed`); and the checkpoint never moves back or changes at a version it
 * already holds. Two tabs signing in at once therefore cannot overwrite each
 * other's keys, undo each other's progress, or bring a removed install back.
 */
export function mayReplaceUserDeviceEnrollment(
  stored: EnrollmentPosition | null,
  next: EnrollmentPosition,
  options?: { readonly allowRecoveryReplacement?: boolean | undefined },
): boolean {
  if (!stored) return next.status !== "removed";
  if (
    options?.allowRecoveryReplacement &&
    stored.status === "removed" &&
    next.deviceId !== stored.deviceId &&
    ((next.status === "enrolled" && next.chainVersion > stored.chainVersion) ||
      (next.status === "pending" && next.chainVersion >= stored.chainVersion))
  ) {
    // Explicit root-authorized cold recovery replaces only a `removed` marker
    // with a brand-new deviceId (`pending` before commit, `enrolled` on a newer
    // chain version after commit), never an active row.
    return true;
  }
  if (stored.status === "removed" || stored.deviceId !== next.deviceId) {
    return false;
  }
  if (next.status === "removed") return true;
  if (stored.status === "enrolled" && next.status !== "enrolled") return false;
  if (stored.chainVersion > next.chainVersion) return false;
  return (
    stored.chainVersion < next.chainVersion ||
    stored.chainVersion === 0 ||
    stored.chainStateHash === next.chainStateHash
  );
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

function unreadable(): never {
  throw new Error("Stored device enrollment is unreadable");
}

export async function loadUserDeviceEnrollment(
  execSql: ExecSql,
  scope: EnrollmentScope,
): Promise<UserDeviceEnrollment | null> {
  await ensureSqlTables(execSql, userDeviceEnrollmentTables);
  const [row] = await getClientSQLitePersistenceRuntime(execSql)
    .db.select()
    .from(userDeviceEnrollments)
    .where(scopeFilter(scope))
    .limit(1);
  if (!row) return null;
  if (row.status === "removed") {
    return {
      chainVersion: row.chainVersion,
      deviceId: row.deviceId,
      status: "removed",
    };
  }
  const held: HeldDeviceKeys = {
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
  };
  const checkpoint =
    row.chainVersion === 0
      ? null
      : {
          userId: scope.userId,
          version: row.chainVersion,
          stateHash: row.chainStateHash,
        };
  if (row.status === "pending")
    return { ...held, status: "pending", checkpoint };
  if (row.status !== "enrolled" || !checkpoint) return unreadable();
  return { ...held, status: "enrolled", checkpoint };
}

/** The whole row for a state: a removed install keeps no secret. */
function toRow(scope: EnrollmentScope, enrollment: UserDeviceEnrollment) {
  const held = enrollment.status === "removed" ? null : enrollment;
  return {
    identityTrustDomain: scope.identityTrustDomain,
    userId: scope.userId,
    status: enrollment.status,
    deviceId: enrollment.deviceId,
    signingPublicKey: held
      ? bytesToBase64(held.signingKeyPair.signingPublicKey)
      : "",
    signingPrivateKey: held
      ? bytesToBase64(held.signingKeyPair.signingPrivateKey)
      : "",
    encapsulationPublicKey: held
      ? bytesToBase64(held.encapsulationKeyPair.publicKey)
      : "",
    encapsulationSecretKey: held
      ? bytesToBase64(held.encapsulationKeyPair.secretKey)
      : "",
    keyEpochSecrets: JSON.stringify(
      (held?.keyEpochSecrets ?? []).map((secret) => bytesToBase64(secret)),
    ),
    chainVersion: held?.checkpoint?.version ?? 0,
    chainStateHash: held?.checkpoint?.stateHash ?? "",
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Moves this install's stored enrollment to `enrollment`, or throws
 * `UserDeviceEnrollmentConflictError` when the stored state does not allow
 * it. Writing `removed` erases the device's private keys and every key epoch
 * secret and leaves the row as a marker.
 *
 * `assertCurrent` is a commit guard: it runs again at commit, so an
 * enrollment computed for a sign-in or database that has since been replaced
 * is never stored.
 */
export async function saveUserDeviceEnrollment(
  execSql: ExecSql,
  scope: EnrollmentScope,
  enrollment: UserDeviceEnrollment,
  assertCurrent: () => void,
  options?: { readonly allowRecoveryReplacement?: boolean | undefined },
): Promise<void> {
  const values = toRow(scope, enrollment);
  await runSerializedSqlMutation(execSql, async (locked) => {
    await ensureSqlTables(locked, userDeviceEnrollmentTables);
    await getClientSQLitePersistenceRuntime(locked).transaction(
      async (tx) => {
        registerClientSQLiteCommitGuard(locked, assertCurrent);
        assertCurrent();
        const [existing] = await tx
          .select({
            chainStateHash: userDeviceEnrollments.chainStateHash,
            chainVersion: userDeviceEnrollments.chainVersion,
            deviceId: userDeviceEnrollments.deviceId,
            status: userDeviceEnrollments.status,
          })
          .from(userDeviceEnrollments)
          .where(scopeFilter(scope))
          .limit(1);
        const persistedValues =
          enrollment.status === "removed" && existing
            ? {
                ...values,
                chainStateHash: existing.chainStateHash,
                chainVersion: existing.chainVersion,
              }
            : values;
        if (
          !mayReplaceUserDeviceEnrollment(
            existing ?? null,
            persistedValues,
            options,
          )
        ) {
          throw new UserDeviceEnrollmentConflictError();
        }
        await tx
          .insert(userDeviceEnrollments)
          .values(persistedValues)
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
              chainStateHash: excludedValue(
                userDeviceEnrollments.chainStateHash,
              ),
              updatedAt: excludedValue(userDeviceEnrollments.updatedAt),
            },
          })
          .run();
      },
      { behavior: "immediate" },
    );
  });
}
