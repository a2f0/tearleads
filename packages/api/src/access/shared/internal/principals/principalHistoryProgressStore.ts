import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type PrincipalHistoryVerificationKind,
  principalHistoryProgress,
} from "@tearleads/api-shared/schema";
import {
  compareCanonicalStrings,
  type ReferencedPrincipalHead,
} from "@tearleads/crypto";
import { and, asc, desc, eq, getTableColumns, lte, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { ByteBudgetCache } from "../../../../utils/byteBudgetCache";
import { sha256Hex } from "../../../../utils/sha256";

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

// Callers pass `head.version` as `throughVersion`; if a bounded historical read
// misses on a cold cache, a later head read overwrites it in one round trip.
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
  input: ProgressLookup,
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

type ProgressLookup = PrincipalHistoryProgressScope & {
  readonly throughVersion: number;
};

/**
 * The newest row at or below the bound. When this process holds that row's
 * ciphertext, the database compares its digest instead of sending it again.
 */
function buildProgressRead(
  executor: DatabaseSession,
  input: ProgressLookup,
  cached: CachedProgressValue | undefined,
) {
  const { progress: progressColumn, ...otherColumns } = getTableColumns(
    principalHistoryProgress,
  );
  const matched = cached
    ? sql<boolean>`encode(sha256(convert_to(${progressColumn}, 'UTF8')), 'hex') = ${cached.sha256}`
    : sql<boolean>`false`;
  return executor
    .select({
      ...otherColumns,
      progress: sql<
        string | null
      >`case when ${matched} then null else ${progressColumn} end`,
      progressMatched: matched,
    })
    .from(principalHistoryProgress)
    .where(
      and(
        scopeFilter(input),
        lte(principalHistoryProgress.version, input.throughVersion),
      ),
    )
    .orderBy(desc(principalHistoryProgress.version))
    .limit(1);
}

function resolveProgressRead(
  input: ProgressLookup,
  cached: CachedProgressValue | undefined,
  row: Awaited<ReturnType<typeof buildProgressRead>>[number] | undefined,
) {
  if (!row) {
    if (cached && input.throughVersion >= cached.version)
      progressByScope.delete(progressScopeCacheKey(input));
    return null;
  }
  const { progressMatched, progress, ...rest } = row;
  // Safe even when a bounded `throughVersion` matches an older row whose
  // ciphertext is byte-for-byte identical: equal SHA-256 implies equal bytes.
  if (cached && progressMatched && progress === null)
    return { ...rest, progress: cached.progress };
  if (progress === null)
    throw new PrincipalHistoryProgressStoreError(
      "Stored principal history progress is invalid",
    );
  rememberCachedProgress(input, rest.version, progress, input.throughVersion);
  return { ...rest, progress };
}

/** Locator columns are untrusted; authenticate the saved verifier before use. */
export async function selectPrincipalHistoryProgress(
  executor: DatabaseSession,
  input: ProgressLookup,
) {
  const cached = progressByScope.get(progressScopeCacheKey(input));
  const [row] = await buildProgressRead(executor, input, cached);
  return resolveProgressRead(input, cached, row);
}

/**
 * `selectPrincipalHistoryProgress` for several distinct scopes, at most 100
 * per statement. Results are in input order.
 */
export async function selectPrincipalHistoryProgressRows(
  executor: DatabaseSession,
  inputs: readonly ProgressLookup[],
) {
  const results: ReturnType<typeof resolveProgressRead>[] = [];
  for (let start = 0; start < inputs.length; start += 100) {
    const batch = inputs.slice(start, start + 100).map((input) => ({
      input,
      cached: progressByScope.get(progressScopeCacheKey(input)),
    }));
    const [first, second, ...others] = batch.map(({ input, cached }) =>
      buildProgressRead(executor, input, cached),
    );
    if (!first) break;
    const rows = await (second ? unionAll(first, second, ...others) : first);
    const byScope = new Map(
      rows.map((row) => [progressScopeCacheKey(row), row]),
    );
    for (const { input, cached } of batch)
      results.push(
        resolveProgressRead(
          input,
          cached,
          byScope.get(progressScopeCacheKey(input)),
        ),
      );
  }
  return results;
}

/** A bounded marker for progress while draining unusable cached prefixes. */
export async function selectOldestPrincipalHistoryProgressId(
  executor: DatabaseSession,
  input: ProgressLookup,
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
