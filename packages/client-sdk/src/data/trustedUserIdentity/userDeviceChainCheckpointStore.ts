import { KeyingVerificationError } from "@tearleads/crypto";
import { and, eq } from "drizzle-orm";
import {
  trustedUserIdentityPinTables,
  userDeviceChainCheckpoints,
} from "../sqlite/schema/trustedUserIdentityPinSchema";
import { getClientSQLitePersistenceRuntime } from "../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../sqlite/sqlSchema";

export interface UserDeviceChainCheckpoint {
  readonly stateHash: string;
  readonly userId: string;
  readonly version: number;
}

export interface UserDeviceChainCheckpointScope {
  readonly identityTrustDomain: string;
  readonly rootRecoveryKeyFingerprint: string;
  readonly rootSigningKeyFingerprint: string;
  readonly userId: string;
}

export interface UserDeviceChainCheckpointStore {
  /**
   * Captures a consistent database/scope handle for one chain read so a
   * mid-read database switch cannot save a checkpoint into another scope's DB.
   */
  beginRead?(): UserDeviceChainCheckpointStore;
  load(
    scope: UserDeviceChainCheckpointScope,
  ): Promise<UserDeviceChainCheckpoint | null>;
  save(
    input: UserDeviceChainCheckpointScope & {
      readonly stateHash: string;
      readonly version: number;
    },
  ): Promise<void>;
}

function assertMonotonicCheckpointTransition(
  existing: { readonly stateHash: string; readonly version: number },
  next: {
    readonly stateHash: string;
    readonly userId: string;
    readonly version: number;
  },
): "unchanged" | "advance" {
  // Another concurrent tab/window sharing the same SQLite database may already
  // have persisted a newer verified head; keep the higher checkpoint instead
  // of regressing or emitting a spurious rollback error.
  if (next.version < existing.version) {
    return "unchanged";
  }
  if (next.version === existing.version) {
    if (existing.stateHash !== next.stateHash) {
      throw new KeyingVerificationError(
        "equivocation",
        `conflicting device-chain checkpoint at version ${next.version} for ${next.userId}`,
      );
    }
    return "unchanged";
  }
  return "advance";
}

function scopeFilter(scope: UserDeviceChainCheckpointScope) {
  return and(
    eq(
      userDeviceChainCheckpoints.identityTrustDomain,
      scope.identityTrustDomain,
    ),
    eq(userDeviceChainCheckpoints.userId, scope.userId),
    eq(
      userDeviceChainCheckpoints.rootSigningKeyFingerprint,
      scope.rootSigningKeyFingerprint,
    ),
    eq(
      userDeviceChainCheckpoints.rootRecoveryKeyFingerprint,
      scope.rootRecoveryKeyFingerprint,
    ),
  );
}

async function loadCheckpointFromDb(
  execSql: ExecSql,
  scope: UserDeviceChainCheckpointScope,
): Promise<UserDeviceChainCheckpoint | null> {
  await ensureSqlTables(execSql, trustedUserIdentityPinTables);
  const db = getClientSQLitePersistenceRuntime(execSql).db;
  const rows = await db
    .select({
      stateHash: userDeviceChainCheckpoints.stateHash,
      userId: userDeviceChainCheckpoints.userId,
      version: userDeviceChainCheckpoints.version,
    })
    .from(userDeviceChainCheckpoints)
    .where(scopeFilter(scope))
    .limit(1);
  const row = rows[0];
  return row
    ? {
        stateHash: row.stateHash,
        userId: row.userId,
        version: row.version,
      }
    : null;
}

async function saveCheckpointToDb(
  execSql: ExecSql,
  input: UserDeviceChainCheckpointScope & {
    readonly stateHash: string;
    readonly version: number;
  },
): Promise<void> {
  await ensureSqlTables(execSql, trustedUserIdentityPinTables);
  await runSerializedSqlMutation(execSql, async () => {
    const db = getClientSQLitePersistenceRuntime(execSql).db;
    const existingRows = await db
      .select({
        stateHash: userDeviceChainCheckpoints.stateHash,
        version: userDeviceChainCheckpoints.version,
      })
      .from(userDeviceChainCheckpoints)
      .where(scopeFilter(input))
      .limit(1);
    const existing = existingRows[0];
    if (
      existing &&
      assertMonotonicCheckpointTransition(existing, input) === "unchanged"
    ) {
      return;
    }
    const now = new Date().toISOString();
    await db
      .insert(userDeviceChainCheckpoints)
      .values({
        identityTrustDomain: input.identityTrustDomain,
        rootRecoveryKeyFingerprint: input.rootRecoveryKeyFingerprint,
        rootSigningKeyFingerprint: input.rootSigningKeyFingerprint,
        stateHash: input.stateHash,
        updatedAt: now,
        userId: input.userId,
        version: input.version,
      })
      .onConflictDoUpdate({
        set: {
          stateHash: input.stateHash,
          updatedAt: now,
          version: input.version,
        },
        target: [
          userDeviceChainCheckpoints.identityTrustDomain,
          userDeviceChainCheckpoints.userId,
          userDeviceChainCheckpoints.rootSigningKeyFingerprint,
          userDeviceChainCheckpoints.rootRecoveryKeyFingerprint,
        ],
      });
  });
}

/**
 * Creates a SQLite-backed monotonic checkpoint store for verified user device
 * chains, keyed by the full root identity and fenced by `(execSql, scopeGeneration)`.
 */
export function createSqliteUserDeviceChainCheckpointStore(
  getExecSql: () => ExecSql | null,
  getScopeGeneration?: () => unknown,
): UserDeviceChainCheckpointStore {
  const createScoped = (
    capturedExecSql: ExecSql | null,
    capturedGeneration: unknown,
  ): UserDeviceChainCheckpointStore => ({
    async load(scope) {
      if (!capturedExecSql) return null;
      if (
        getExecSql() !== capturedExecSql ||
        (getScopeGeneration && getScopeGeneration() !== capturedGeneration)
      ) {
        return null;
      }
      return loadCheckpointFromDb(capturedExecSql, scope);
    },
    async save(input) {
      if (!capturedExecSql) return;
      if (
        getExecSql() !== capturedExecSql ||
        (getScopeGeneration && getScopeGeneration() !== capturedGeneration)
      ) {
        return;
      }
      await saveCheckpointToDb(capturedExecSql, input);
    },
  });

  return {
    beginRead() {
      return createScoped(getExecSql(), getScopeGeneration?.());
    },
    async load(scope) {
      const execSql = getExecSql();
      return execSql ? loadCheckpointFromDb(execSql, scope) : null;
    },
    async save(input) {
      const execSql = getExecSql();
      if (!execSql) return;
      await saveCheckpointToDb(execSql, input);
    },
  };
}
