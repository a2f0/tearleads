import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  type TransparencyStoredCheckpoint,
  type TransparencyStoredWitnessCosignature,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { reconstructC2spSignedNote } from "./c2spNote";
import {
  type TransparencyLogWitnessPolicyConfig,
  type TransparencyWitnessTargetConfig,
  validateTransparencyWitnessPolicy,
} from "./config";
import {
  buildConsistencyProofForLog,
  submitCheckpointToSingleWitness,
  type WitnessFetchFn,
} from "./witnessClient";

export interface WitnessFailureDetail {
  readonly reason: string;
  readonly witnessId: string;
}

export interface WitnessCheckpointResult {
  readonly advanced: boolean;
  readonly logId: string;
  readonly quietLogRefresh: boolean;
  readonly quorumMet: boolean;
  readonly requiredWitnesses: number;
  readonly status:
    | "not_found"
    | "quorum_failed"
    | "skipped_inactive"
    | "skipped_unsigned"
    | "witnessed";
  readonly treeSize: number;
  readonly verifiedCount: number;
  readonly witnessFailures: readonly WitnessFailureDetail[];
}

export interface TransparencyWitnessSweepSummary {
  readonly failed: number;
  readonly logsExamined: number;
  readonly quietLogRefreshes: number;
  readonly skippedPqOnly: number;
  readonly witnessedLogs: number;
}

function skippedWitnessResult(input: {
  readonly logId: string;
  readonly requiredWitnesses: number;
  readonly status: "not_found" | "skipped_inactive" | "skipped_unsigned";
  readonly treeSize: number;
}): WitnessCheckpointResult {
  return {
    advanced: false,
    logId: input.logId,
    quietLogRefresh: false,
    quorumMet: false,
    requiredWitnesses: input.requiredWitnesses,
    status: input.status,
    treeSize: input.treeSize,
    verifiedCount: 0,
    witnessFailures: [],
  };
}

function partitionWitnessOutcomes(
  settled: readonly PromiseSettledResult<TransparencyStoredWitnessCosignature>[],
  witnesses: readonly TransparencyWitnessTargetConfig[],
): {
  readonly verifiedCosignatures: TransparencyStoredWitnessCosignature[];
  readonly witnessFailures: WitnessFailureDetail[];
} {
  const verifiedCosignatures: TransparencyStoredWitnessCosignature[] = [];
  const witnessFailures: WitnessFailureDetail[] = [];
  for (let index = 0; index < settled.length; index += 1) {
    const outcome = settled[index];
    const target = witnesses[index];
    if (!outcome || !target) {
      continue;
    }
    if (outcome.status === "fulfilled") {
      verifiedCosignatures.push(outcome.value);
    } else {
      const reason =
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason);
      witnessFailures.push({ reason, witnessId: target.witnessId });
    }
  }
  return { verifiedCosignatures, witnessFailures };
}

function assertWitnessableLogState(
  log: typeof transparencyLogs.$inferSelect,
  policy: TransparencyLogWitnessPolicyConfig,
): {
  readonly noteBody: string;
  readonly signedCheckpoint: TransparencyStoredCheckpoint;
  readonly signedNote: string;
} {
  if (log.signedCheckpoint === null) {
    throw new Error("Expected signed checkpoint");
  }
  if (log.c2spLogVkey === null) {
    throw new Error(
      `Transparency log '${log.logId}' has no c2spLogVkey for C2SP external witnessing`,
    );
  }
  if (policy.logId !== log.logId) {
    throw new Error(
      `Witness policy logId '${policy.logId}' does not match log '${log.logId}'`,
    );
  }
  const signedCheckpoint = log.signedCheckpoint;
  const { c2spLogPublicKey, noteBody, signedNote } = reconstructC2spSignedNote(
    signedCheckpoint,
    log.c2spLogVkey,
  );
  validateTransparencyWitnessPolicy(policy, c2spLogPublicKey);

  if (
    log.witnessedCheckpoint !== null &&
    log.witnessedTreeSize === signedCheckpoint.treeSize &&
    (log.witnessedCheckpoint.logRoot !== signedCheckpoint.logRoot ||
      log.witnessedCheckpoint.mapRoot !== signedCheckpoint.mapRoot)
  ) {
    throw new Error(
      `Equivocation detected on '${log.logId}' at treeSize ${signedCheckpoint.treeSize}: signed checkpoint disagrees with witnessed checkpoint`,
    );
  }
  return { noteBody, signedCheckpoint, signedNote };
}

async function persistMonotonicWitnessedCheckpoint(input: {
  readonly db: ApiDatabase;
  readonly logId: string;
  readonly now: Date;
  readonly signedCheckpoint: TransparencyStoredCheckpoint;
  readonly verifiedCosignatures: readonly TransparencyStoredWitnessCosignature[];
}): Promise<boolean> {
  const sorted = [...input.verifiedCosignatures].sort((left, right) =>
    compareCanonicalStrings(left.witnessId, right.witnessId),
  );
  const witnessedCheckpoint: TransparencyStoredCheckpoint = {
    ...input.signedCheckpoint,
    witnessCosignatures: sorted,
  };
  const targetTreeSize = input.signedCheckpoint.treeSize;
  const equalSizeSameRoot =
    input.signedCheckpoint.mapRoot === null
      ? sql`(${transparencyLogs.witnessedCheckpoint} IS NULL OR ((${transparencyLogs.witnessedCheckpoint}->>'logRoot') = ${input.signedCheckpoint.logRoot} AND (${transparencyLogs.witnessedCheckpoint}->>'mapRoot') IS NULL))`
      : sql`(${transparencyLogs.witnessedCheckpoint} IS NULL OR ((${transparencyLogs.witnessedCheckpoint}->>'logRoot') = ${input.signedCheckpoint.logRoot} AND (${transparencyLogs.witnessedCheckpoint}->>'mapRoot') = ${input.signedCheckpoint.mapRoot}))`;

  const updated = await input.db
    .update(transparencyLogs)
    .set({
      updatedAt: input.now,
      witnessedAt: input.now,
      witnessedCheckpoint,
      witnessedTreeSize: targetTreeSize,
    })
    .where(
      and(
        eq(transparencyLogs.logId, input.logId),
        inArray(transparencyLogs.status, ["active", "frozen"]),
        sql`${transparencyLogs.signedTreeSize} >= ${targetTreeSize}`,
        or(
          lt(transparencyLogs.witnessedTreeSize, targetTreeSize),
          and(
            eq(transparencyLogs.witnessedTreeSize, targetTreeSize),
            or(
              isNull(transparencyLogs.witnessedAt),
              lte(transparencyLogs.witnessedAt, input.now),
            ),
            equalSizeSameRoot,
          ),
        ),
      ),
    )
    .returning({ witnessedTreeSize: transparencyLogs.witnessedTreeSize });

  return updated.length > 0;
}

async function submitToWitnessQuorum(input: {
  readonly db: ApiDatabase;
  readonly fetchFn: WitnessFetchFn;
  readonly initialOldSize: number;
  readonly logId: string;
  readonly noteBody: string;
  readonly nowUnixSeconds: number;
  readonly policy: TransparencyLogWitnessPolicyConfig;
  readonly signedNote: string;
  readonly treeSize: number;
}): Promise<{
  readonly verifiedCosignatures: TransparencyStoredWitnessCosignature[];
  readonly witnessFailures: WitnessFailureDetail[];
}> {
  const initialProofHex = await buildConsistencyProofForLog(
    input.db,
    input.logId,
    input.initialOldSize,
    input.treeSize,
  );
  const settled = await Promise.allSettled(
    input.policy.witnesses.map((witness) =>
      submitCheckpointToSingleWitness({
        db: input.db,
        fetchFn: input.fetchFn,
        initialOldSize: input.initialOldSize,
        initialProofHex,
        logId: input.logId,
        noteBody: input.noteBody,
        nowUnixSeconds: input.nowUnixSeconds,
        requestTimeoutMs: input.policy.requestTimeoutMs,
        signedNote: input.signedNote,
        treeSize: input.treeSize,
        witness,
      }),
    ),
  );
  return partitionWitnessOutcomes(settled, input.policy.witnesses);
}

/**
 * Submits the log's latest signed checkpoint to its configured C2SP
 * `tlog-witness` quorum (`2M - N > f`), verifies every cosignature via Rust
 * `verifyC2spCosignatureLine`, and monotonically persists
 * `(witnessedTreeSize, witnessedCheckpoint, witnessedAt)`.
 */
export async function witnessTransparencyLogCheckpoint(
  db: ApiDatabase,
  input: {
    readonly fetchFn?: WitnessFetchFn | undefined;
    readonly logId: string;
    readonly now?: Date | undefined;
    readonly policy: TransparencyLogWitnessPolicyConfig;
  },
): Promise<WitnessCheckpointResult> {
  const now = input.now ?? new Date();
  const [log] = await db
    .select()
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, input.logId))
    .limit(1);

  if (!log) {
    return skippedWitnessResult({
      logId: input.logId,
      requiredWitnesses: input.policy.requiredWitnesses,
      status: "not_found",
      treeSize: 0,
    });
  }
  if (log.status !== "active" && log.status !== "frozen") {
    return skippedWitnessResult({
      logId: log.logId,
      requiredWitnesses: input.policy.requiredWitnesses,
      status: "skipped_inactive",
      treeSize: log.signedTreeSize,
    });
  }
  if (log.signedCheckpoint === null) {
    return skippedWitnessResult({
      logId: log.logId,
      requiredWitnesses: input.policy.requiredWitnesses,
      status: "skipped_unsigned",
      treeSize: 0,
    });
  }

  const { noteBody, signedCheckpoint, signedNote } = assertWitnessableLogState(
    log,
    input.policy,
  );
  const { verifiedCosignatures, witnessFailures } = await submitToWitnessQuorum(
    {
      db,
      fetchFn: input.fetchFn ?? fetch,
      initialOldSize: Math.min(
        log.witnessedTreeSize,
        signedCheckpoint.treeSize,
      ),
      logId: log.logId,
      noteBody,
      nowUnixSeconds: Math.floor(now.getTime() / 1000),
      policy: input.policy,
      signedNote,
      treeSize: signedCheckpoint.treeSize,
    },
  );
  const quietLogRefresh = log.witnessedTreeSize === signedCheckpoint.treeSize;

  if (verifiedCosignatures.length < input.policy.requiredWitnesses) {
    return {
      advanced: false,
      logId: log.logId,
      quietLogRefresh,
      quorumMet: false,
      requiredWitnesses: input.policy.requiredWitnesses,
      status: "quorum_failed",
      treeSize: signedCheckpoint.treeSize,
      verifiedCount: verifiedCosignatures.length,
      witnessFailures,
    };
  }

  const advanced = await persistMonotonicWitnessedCheckpoint({
    db,
    logId: log.logId,
    now,
    signedCheckpoint,
    verifiedCosignatures,
  });
  return {
    advanced,
    logId: log.logId,
    quietLogRefresh,
    quorumMet: true,
    requiredWitnesses: input.policy.requiredWitnesses,
    status: "witnessed",
    treeSize: signedCheckpoint.treeSize,
    verifiedCount: verifiedCosignatures.length,
    witnessFailures,
  };
}

async function witnessSingleSweepLog(input: {
  readonly c2spLogVkey: string | null;
  readonly db: ApiDatabase;
  readonly fetchFn?: WitnessFetchFn | undefined;
  readonly logId: string;
  readonly now?: Date | undefined;
  readonly policy: TransparencyLogWitnessPolicyConfig | undefined;
}): Promise<"failed" | "quiet_refresh" | "skipped_pq_only" | "witnessed"> {
  if (input.c2spLogVkey === null && input.policy === undefined) {
    return "skipped_pq_only";
  }
  if (input.policy === undefined) {
    console.error(
      `[transparency.witness] missing witness policy configuration for log '${input.logId}'`,
    );
    return "failed";
  }
  try {
    const outcome = await witnessTransparencyLogCheckpoint(input.db, {
      fetchFn: input.fetchFn,
      logId: input.logId,
      now: input.now,
      policy: input.policy,
    });
    if (outcome.status === "witnessed") {
      return outcome.quietLogRefresh ? "quiet_refresh" : "witnessed";
    }
    if (outcome.status === "quorum_failed") {
      const reasons = outcome.witnessFailures
        .map((failure) => `${failure.witnessId}: ${failure.reason}`)
        .join("; ");
      console.error(
        `[transparency.witness] log '${input.logId}' quorum failed (${outcome.verifiedCount}/${outcome.requiredWitnesses}): ${reasons}`,
      );
      return "failed";
    }
    return "witnessed";
  } catch (error) {
    console.error(`[transparency.witness] log '${input.logId}' failed:`, error);
    return "failed";
  }
}

/**
 * Scheduled witnessing sweep across all `active` and `frozen` transparency logs
 * that have a signed checkpoint (optionally scoped to `logIds`).
 */
export async function runTransparencyWitnessSweep(
  db: ApiDatabase,
  input: {
    readonly fetchFn?: WitnessFetchFn | undefined;
    readonly logIds?: readonly string[] | undefined;
    readonly now?: Date | undefined;
    readonly policiesByLogId: ReadonlyMap<
      string,
      TransparencyLogWitnessPolicyConfig
    >;
  },
): Promise<TransparencyWitnessSweepSummary> {
  if (input.logIds !== undefined && input.logIds.length === 0) {
    return {
      failed: 0,
      logsExamined: 0,
      quietLogRefreshes: 0,
      skippedPqOnly: 0,
      witnessedLogs: 0,
    };
  }
  const whereClause =
    input.logIds === undefined
      ? and(
          inArray(transparencyLogs.status, ["active", "frozen"]),
          isNotNull(transparencyLogs.signedCheckpoint),
        )
      : and(
          inArray(transparencyLogs.status, ["active", "frozen"]),
          isNotNull(transparencyLogs.signedCheckpoint),
          inArray(transparencyLogs.logId, [...input.logIds]),
        );

  const logs = await db
    .select({
      c2spLogVkey: transparencyLogs.c2spLogVkey,
      logId: transparencyLogs.logId,
    })
    .from(transparencyLogs)
    .where(whereClause)
    .orderBy(asc(transparencyLogs.logId));

  let failed = 0;
  let quietLogRefreshes = 0;
  let skippedPqOnly = 0;
  let witnessedLogs = 0;

  for (const log of logs) {
    const result = await witnessSingleSweepLog({
      c2spLogVkey: log.c2spLogVkey,
      db,
      fetchFn: input.fetchFn,
      logId: log.logId,
      now: input.now,
      policy: input.policiesByLogId.get(log.logId),
    });
    if (result === "skipped_pq_only") skippedPqOnly += 1;
    else if (result === "failed") failed += 1;
    else {
      witnessedLogs += 1;
      if (result === "quiet_refresh") quietLogRefreshes += 1;
    }
  }

  return {
    failed,
    logsExamined: logs.length,
    quietLogRefreshes,
    skippedPqOnly,
    witnessedLogs,
  };
}
