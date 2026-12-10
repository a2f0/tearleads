import {
  KeyingVerificationError,
  type UserDeviceChainProgress,
  type UserDeviceStateCheckpoint,
} from "@tearleads/crypto";
import { and, eq, sql } from "drizzle-orm";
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
import {
  encodeStoredChain,
  restoreStoredChain,
} from "./storedDeviceChainProgress";

export interface UserDeviceChainCheckpointScope {
  readonly identityTrustDomain: string;
  readonly rootRecoveryKeyFingerprint: string;
  readonly rootSigningKeyFingerprint: string;
  readonly userId: string;
}

/** A checkpoint to store, with the verified chain it is the head of. */
type UserDeviceChainCheckpointWrite = UserDeviceChainCheckpointScope & {
  /**
   * The chain verified to `version`, stored in the checkpoint's row and
   * statement. Without one, an advance clears the chain the row held.
   */
  readonly progress?: UserDeviceChainProgress | undefined;
  readonly stateHash: string;
  readonly version: number;
};

/** What the store holds for one chain. */
export interface StoredUserDeviceChain {
  readonly checkpoint: UserDeviceStateCheckpoint;
  /**
   * The verified chain stored with the checkpoint, when it was asked for and
   * is the chain the checkpoint pins (`restoreStoredChain`). Null otherwise.
   */
  readonly progress: UserDeviceChainProgress | null;
  /**
   * The row holds no chain, or held one that was asked for and is not the
   * checkpoint's: the next verified chain at this checkpoint is stored.
   */
  readonly needsProgress: boolean;
}

export interface UserDeviceChainCheckpointReadScope {
  /** Token identifying the database/scope captured for this read, or null if unavailable. */
  readonly scopeToken: unknown;
  isCurrent(): boolean;
  /**
   * Reads the checkpoint in one statement. `withProgress` also reads the
   * stored chain, which a reader that already holds the chain has no use for.
   */
  loadStored(
    scope: UserDeviceChainCheckpointScope,
    options: { readonly withProgress: boolean },
  ): Promise<StoredUserDeviceChain | null>;
  /**
   * Persists the checkpoint if the captured database/scope is still current.
   * Returns `true` if durably present in that database, `false` if skipped.
   */
  save(input: UserDeviceChainCheckpointWrite): Promise<boolean>;
}

export interface UserDeviceChainCheckpointStore {
  /** Captures a consistent database/scope handle for one chain read. */
  beginRead(): UserDeviceChainCheckpointReadScope;
  /** Returns the currently active database/scope token, or null when DB is not ready. */
  currentScopeToken(): unknown;
  load(
    scope: UserDeviceChainCheckpointScope,
  ): Promise<UserDeviceStateCheckpoint | null>;
  save(input: UserDeviceChainCheckpointWrite): Promise<boolean>;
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

/**
 * Reads one row in one statement. Without `withProgress` the stored chain is
 * not read: the statement only says whether there is one.
 */
async function loadStoredFromDb(
  execSql: ExecSql,
  scope: UserDeviceChainCheckpointScope,
  withProgress: boolean,
): Promise<StoredUserDeviceChain | null> {
  await ensureSqlTables(execSql, trustedUserIdentityPinTables);
  const db = getClientSQLitePersistenceRuntime(execSql).db;
  const rows = await db
    .select({
      stateHash: userDeviceChainCheckpoints.stateHash,
      userId: userDeviceChainCheckpoints.userId,
      verifiedProgress: withProgress
        ? userDeviceChainCheckpoints.verifiedProgress
        : sql<
            string | null
          >`case when ${userDeviceChainCheckpoints.verifiedProgress} is null then null else '' end`,
      version: userDeviceChainCheckpoints.version,
    })
    .from(userDeviceChainCheckpoints)
    .where(scopeFilter(scope))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  const checkpoint = {
    stateHash: row.stateHash,
    userId: row.userId,
    version: row.version,
  };
  if (!withProgress) {
    return {
      checkpoint,
      needsProgress: row.verifiedProgress === null,
      progress: null,
    };
  }
  const progress = await restoreStoredChain(row.verifiedProgress, {
    checkpoint,
    rootRecoveryKeyFingerprint: scope.rootRecoveryKeyFingerprint,
    rootSigningKeyFingerprint: scope.rootSigningKeyFingerprint,
  });
  return { checkpoint, needsProgress: progress === null, progress };
}

async function saveCheckpointToDb(
  execSql: ExecSql,
  input: UserDeviceChainCheckpointWrite,
): Promise<void> {
  await ensureSqlTables(execSql, trustedUserIdentityPinTables);
  const verifiedProgress = input.progress
    ? encodeStoredChain(input.progress)
    : null;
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
      // The checkpoint stands. A chain verified to exactly that state is
      // stored with it; one behind a newer checkpoint is not.
      if (verifiedProgress !== null && existing.version === input.version) {
        await db
          .update(userDeviceChainCheckpoints)
          .set({ verifiedProgress })
          .where(
            and(
              scopeFilter(input),
              eq(userDeviceChainCheckpoints.version, input.version),
              eq(userDeviceChainCheckpoints.stateHash, input.stateHash),
            ),
          );
      }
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
        verifiedProgress,
        version: input.version,
      })
      .onConflictDoUpdate({
        set: {
          stateHash: input.stateHash,
          updatedAt: now,
          verifiedProgress,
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

/**
 * Stores a verified chain's head as the checkpoint, with the chain itself,
 * when the store holds no checkpoint, an older one, or one without a usable
 * chain. Returns whether the checkpoint is durably present.
 */
export async function persistVerifiedChainCheckpoint(input: {
  readonly progress: UserDeviceChainProgress;
  /** The stored chain was refused while it was being extended. */
  readonly replaceStoredProgress: boolean;
  readonly scope: UserDeviceChainCheckpointScope;
  readonly scopedCheckpoints: UserDeviceChainCheckpointReadScope;
  readonly stored: StoredUserDeviceChain | null;
}): Promise<boolean> {
  const { progress, stored } = input;
  const version = progress.head.version;
  const needsSave =
    !stored ||
    version > stored.checkpoint.version ||
    stored.needsProgress ||
    input.replaceStoredProgress;
  if (!needsSave) return input.scopedCheckpoints.isCurrent();
  const stateHash = progress.stateHashes[version - 1];
  if (!stateHash) return false;
  return input.scopedCheckpoints.save({
    ...input.scope,
    progress,
    stateHash,
    version,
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
        async loadStored(scope, options) {
          if (!capturedExecSql || !isCurrent()) return null;
          return loadStoredFromDb(capturedExecSql, scope, options.withProgress);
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
      const stored = execSql
        ? await loadStoredFromDb(execSql, scope, false)
        : null;
      return stored?.checkpoint ?? null;
    },
    async save(input) {
      const execSql = getExecSql();
      if (!execSql) return false;
      await saveCheckpointToDb(execSql, input);
      return true;
    },
  };
}
