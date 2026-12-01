import { createHash } from "node:crypto";
import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type PrincipalHistoryVerificationKind,
  principalHistoryProgress,
} from "@tearleads/api-shared/schema";
import {
  compareCanonicalStrings,
  type ReferencedPrincipalHead,
} from "@tearleads/crypto";
import { and, asc, desc, eq, lte, sql } from "drizzle-orm";
import { ByteBudgetCache } from "../../../utils/byteBudgetCache";

interface CachedProgressValue {
  readonly progress: string;
  readonly sha256: string;
  readonly version: number;
}

/**
 * Process-local ciphertext cache bounded to 2 MiB per Workers isolate (4 MiB
 * combined with `principalPolicyArtifacts`, leaving >28 MiB of the 32 MiB
 * non-body isolate heap margin; see `docs/limits-soft.md`). Every read still
 * executes a live MVCC SQL query and verifies SHA-256 + authenticated MAC
 * against the database row before returning cached bytes.
 */
const progressByScope = new ByteBudgetCache<CachedProgressValue>(
  2 * 1024 * 1024,
);

class PrincipalHistoryProgressStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrincipalHistoryProgressStoreError";
  }
}

function progressScopeCacheKey(input: PrincipalHistoryProgressScope): string {
  return JSON.stringify([
    input.principalType,
    input.principalId,
    input.verificationKind,
    input.inputHash,
    input.protectionId,
  ]);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function rememberCachedProgress(
  scope: PrincipalHistoryProgressScope,
  version: number,
  progress: string,
  throughVersion?: number,
): void {
  const key = progressScopeCacheKey(scope);
  const existing = progressByScope.get(key);
  if (
    existing &&
    throughVersion !== undefined &&
    throughVersion < existing.version
  ) {
    return;
  }
  progressByScope.set(
    key,
    { progress, sha256: sha256Hex(progress), version },
    progress.length * 2 + 128,
  );
}

/** Drop process-local cached progress ciphertexts (e.g. for cold-read probes). */
export function clearPrincipalHistoryProgressCache(): void {
  progressByScope.clear();
}

export interface PrincipalHistoryProgressScope {
  readonly principalType: ReferencedPrincipalHead["principalType"];
  readonly principalId: string;
  readonly verificationKind: PrincipalHistoryVerificationKind;
  readonly inputHash: string;
  readonly protectionId: string;
}

function scopeFilter(input: PrincipalHistoryProgressScope) {
  return and(
    eq(principalHistoryProgress.principalType, input.principalType),
    eq(principalHistoryProgress.principalId, input.principalId),
    eq(principalHistoryProgress.verificationKind, input.verificationKind),
    eq(principalHistoryProgress.inputHash, input.inputHash),
    eq(principalHistoryProgress.protectionId, input.protectionId),
  );
}

/** Drain the oldest hints so a damaged subtree eventually rebuilds from genesis. */
export async function selectPrincipalHistoryProgressForDiscard(
  executor: DatabaseSession,
  input: PrincipalHistoryProgressScope & { readonly throughVersion: number },
) {
  return executor
    .select({
      id: principalHistoryProgress.id,
      progress: principalHistoryProgress.progress,
    })
    .from(principalHistoryProgress)
    .where(
      and(
        scopeFilter(input),
        lte(principalHistoryProgress.version, input.throughVersion),
      ),
    )
    .orderBy(asc(principalHistoryProgress.version))
    .limit(32);
}

/** Locator columns are untrusted; authenticate the saved verifier before use. */
export async function selectPrincipalHistoryProgress(
  executor: DatabaseSession,
  input: PrincipalHistoryProgressScope & { readonly throughVersion: number },
) {
  const cached = progressByScope.get(progressScopeCacheKey(input));
  const where = and(
    scopeFilter(input),
    lte(principalHistoryProgress.version, input.throughVersion),
  );
  if (cached) {
    const matchExpr = sql<boolean>`encode(sha256(convert_to(${principalHistoryProgress.progress}, 'UTF8')), 'hex') = ${cached.sha256}`;
    const [row] = await executor
      .select({
        id: principalHistoryProgress.id,
        principalType: principalHistoryProgress.principalType,
        principalId: principalHistoryProgress.principalId,
        verificationKind: principalHistoryProgress.verificationKind,
        inputHash: principalHistoryProgress.inputHash,
        protectionId: principalHistoryProgress.protectionId,
        version: principalHistoryProgress.version,
        keyEpoch: principalHistoryProgress.keyEpoch,
        stateHash: principalHistoryProgress.stateHash,
        keyFingerprint: principalHistoryProgress.keyFingerprint,
        progress: sql<
          string | null
        >`case when ${matchExpr} then null else ${principalHistoryProgress.progress} end`,
        progressMatched: matchExpr,
        updatedAt: principalHistoryProgress.updatedAt,
      })
      .from(principalHistoryProgress)
      .where(where)
      .orderBy(desc(principalHistoryProgress.version))
      .limit(1);
    if (!row) {
      if (input.throughVersion >= cached.version) {
        progressByScope.delete(progressScopeCacheKey(input));
      }
      return null;
    }
    const { progressMatched, progress, ...rest } = row;
    // Safe even when a bounded `throughVersion` matches an older row whose
    // ciphertext is byte-for-byte identical: equal SHA-256 implies equal bytes.
    if (progressMatched && progress === null) {
      return { ...rest, progress: cached.progress };
    }
    if (progress === null) {
      throw new PrincipalHistoryProgressStoreError(
        "Stored principal history progress is invalid",
      );
    }
    rememberCachedProgress(input, rest.version, progress, input.throughVersion);
    return { ...rest, progress };
  }
  const [row] = await executor
    .select()
    .from(principalHistoryProgress)
    .where(where)
    .orderBy(desc(principalHistoryProgress.version))
    .limit(1);
  if (row) {
    rememberCachedProgress(
      input,
      row.version,
      row.progress,
      input.throughVersion,
    );
  }
  return row ?? null;
}

/** A bounded marker for progress while draining unusable cached prefixes. */
export async function selectOldestPrincipalHistoryProgressId(
  executor: DatabaseSession,
  input: PrincipalHistoryProgressScope & { readonly throughVersion: number },
): Promise<string | null> {
  const [row] = await executor
    .select({ id: principalHistoryProgress.id })
    .from(principalHistoryProgress)
    .where(
      and(
        scopeFilter(input),
        lte(principalHistoryProgress.version, input.throughVersion),
      ),
    )
    .orderBy(asc(principalHistoryProgress.version))
    .limit(1);
  return row?.id ?? null;
}

type PrincipalHistoryProgressRow = PrincipalHistoryProgressScope &
  ReferencedPrincipalHead & {
    readonly id?: string;
    readonly progress: string;
    readonly updatedAt?: Date;
  };

function progressRowOrder(row: PrincipalHistoryProgressRow): string {
  return JSON.stringify([
    row.principalType,
    row.principalId,
    row.verificationKind,
    row.inputHash,
    row.protectionId,
  ]);
}

/**
 * Upsert progress rows, at most 100 per statement. Each row has a distinct
 * key, and rows are written in key order so concurrent batches lock shared
 * keys in the same order.
 */
export async function upsertPrincipalHistoryProgress(
  executor: DatabaseSession,
  rows: readonly PrincipalHistoryProgressRow[],
): Promise<void> {
  const sorted = [...rows].sort(
    (left, right) =>
      compareCanonicalStrings(
        progressRowOrder(left),
        progressRowOrder(right),
      ) || left.version - right.version,
  );
  const updatedAt = new Date();
  for (let start = 0; start < sorted.length; start += 100) {
    await executor
      .insert(principalHistoryProgress)
      .values(sorted.slice(start, start + 100))
      .onConflictDoUpdate({
        target: [
          principalHistoryProgress.principalType,
          principalHistoryProgress.principalId,
          principalHistoryProgress.verificationKind,
          principalHistoryProgress.inputHash,
          principalHistoryProgress.protectionId,
          principalHistoryProgress.version,
        ],
        set: {
          protectionId: sql`excluded.protection_id`,
          stateHash: sql`excluded.state_hash`,
          keyEpoch: sql`excluded.key_epoch`,
          keyFingerprint: sql`excluded.key_fingerprint`,
          progress: sql`excluded.progress`,
          updatedAt,
        },
      });
  }
  for (const row of sorted) {
    rememberCachedProgress(row, row.version, row.progress);
  }
}

/** Remove only the invalid hint observed, preserving a concurrent replacement. */
export async function discardPrincipalHistoryProgress(
  executor: DatabaseSession,
  input: { readonly id: string; readonly progress: string },
): Promise<void> {
  await executor
    .delete(principalHistoryProgress)
    .where(
      and(
        eq(principalHistoryProgress.id, input.id),
        eq(principalHistoryProgress.progress, input.progress),
      ),
    );
}
