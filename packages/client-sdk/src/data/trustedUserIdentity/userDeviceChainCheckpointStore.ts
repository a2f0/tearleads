import {
  KeyingVerificationError,
  type UserDeviceStateCheckpoint,
} from "@tearleads/crypto";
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

export interface UserDeviceChainCheckpointScope {
  readonly identityTrustDomain: string;
  readonly rootRecoveryKeyFingerprint: string;
  readonly rootSigningKeyFingerprint: string;
  readonly userId: string;
}

export interface UserDeviceChainCheckpointReadScope {
  /** Token identifying the database/scope captured for this read, or null if unavailable. */
  readonly scopeToken: unknown;
  isCurrent(): boolean;
  load(
    scope: UserDeviceChainCheckpointScope,
  ): Promise<UserDeviceStateCheckpoint | null>;
  /**
   * Persists the checkpoint if the captured database/scope is still current.
   * Returns `true` if durably present in that database, `false` if skipped.
   */
  save(
    input: UserDeviceChainCheckpointScope & {
      readonly stateHash: string;
      readonly version: number;
    },
  ): Promise<boolean>;
}

export interface UserDeviceChainCheckpointStore {
  /** Captures a consistent database/scope handle for one chain read. */
  beginRead(): UserDeviceChainCheckpointReadScope;
  /** Returns the currently active database/scope token, or null when DB is not ready. */
  currentScopeToken(): unknown;
  load(
    scope: UserDeviceChainCheckpointScope,
  ): Promise<UserDeviceStateCheckpoint | null>;
  save(
    input: UserDeviceChainCheckpointScope & {
      readonly stateHash: string;
      readonly version: number;
    },
  ): Promise<boolean>;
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
): Promise<UserDeviceStateCheckpoint | null> {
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

export function checkpointScopeForIdentity(identity: {
  readonly encapsulationKeyFingerprint: string;
  readonly identityTrustDomain: string;
  readonly signingKeyFingerprint: string;
  readonly userId: string;
}): UserDeviceChainCheckpointScope {
  return {
    identityTrustDomain: identity.identityTrustDomain,
    rootRecoveryKeyFingerprint: identity.encapsulationKeyFingerprint,
    rootSigningKeyFingerprint: identity.signingKeyFingerprint,
    userId: identity.userId,
  };
}

export async function persistVerifiedChainCheckpoint(input: {
  readonly checkpoint: UserDeviceStateCheckpoint | null;
  readonly headHash: string | undefined;
  readonly headVersion: number;
  readonly scope: UserDeviceChainCheckpointScope;
  readonly scopedCheckpoints: UserDeviceChainCheckpointReadScope;
}): Promise<boolean> {
  const needsSave =
    !input.checkpoint || input.headVersion > input.checkpoint.version;
  if (!needsSave) return input.scopedCheckpoints.isCurrent();
  if (!input.headHash) return false;
  return input.scopedCheckpoints.save({
    ...input.scope,
    stateHash: input.headHash,
    version: input.headVersion,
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
  return {
    beginRead() {
      const capturedExecSql = getExecSql();
      const capturedGeneration = getScopeGeneration?.();
      const isCurrent = () =>
        capturedExecSql !== null &&
        getExecSql() === capturedExecSql &&
        (!getScopeGeneration || getScopeGeneration() === capturedGeneration);
      return {
        isCurrent,
        scopeToken: capturedExecSql,
        async load(scope) {
          if (!capturedExecSql || !isCurrent()) return null;
          return loadCheckpointFromDb(capturedExecSql, scope);
        },
        async save(input) {
          if (!capturedExecSql || !isCurrent()) return false;
          await saveCheckpointToDb(capturedExecSql, input);
          return true;
        },
      };
    },
    currentScopeToken() {
      return getExecSql();
    },
    async load(scope) {
      const execSql = getExecSql();
      return execSql ? loadCheckpointFromDb(execSql, scope) : null;
    },
    async save(input) {
      const execSql = getExecSql();
      if (!execSql) return false;
      await saveCheckpointToDb(execSql, input);
      return true;
    },
  };
}
