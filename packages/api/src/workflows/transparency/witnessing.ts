import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  type TransparencyStoredCheckpoint,
  type TransparencyStoredWitnessCosignature,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import { compareCanonicalStrings } from "@tearleads/crypto";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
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
  validateTransparencyWitnessPolicy,
} from "./config";
import {
  quorumFreshnessFloor,
  submitToWitnessQuorum,
  type WitnessFailureDetail,
  type WitnessFetchFn,
} from "./witnessClient";

export type TransparencyFailureReporter = (
  error: unknown,
  operation: ApiDiagnosticOperation,
) => void;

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

function priorWitnessTimestampsById(
  log: typeof transparencyLogs.$inferSelect,
  targetTreeSize: number,
): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  if (
    log.witnessedCheckpoint === null ||
    log.witnessedTreeSize !== targetTreeSize
  ) {
    return map;
  }
  for (const cosig of log.witnessedCheckpoint.witnessCosignatures) {
    const existing = map.get(cosig.witnessId);
    if (existing === undefined || cosig.timestampUnixSeconds > existing) {
      map.set(cosig.witnessId, cosig.timestampUnixSeconds);
    }
  }
  return map;
}

function checkQuorumAcceptance(input: {
  readonly log: typeof transparencyLogs.$inferSelect;
  readonly quietLogRefresh: boolean;
  readonly requiredWitnesses: number;
  readonly verifiedCosignatures: readonly TransparencyStoredWitnessCosignature[];
  readonly witnessFailures: readonly WitnessFailureDetail[];
}): readonly WitnessFailureDetail[] | null {
  if (input.verifiedCosignatures.length < input.requiredWitnesses) {
    return input.witnessFailures;
  }
  if (input.quietLogRefresh && input.log.witnessedCheckpoint !== null) {
    const priorFloor = quorumFreshnessFloor(
      input.log.witnessedCheckpoint.witnessCosignatures,
      input.requiredWitnesses,
    );
    const nextFloor = quorumFreshnessFloor(
      input.verifiedCosignatures,
      input.requiredWitnesses,
    );
    if (nextFloor < priorFloor) {
      return [
        ...input.witnessFailures,
        {
          reason: `quiet-log refresh regressed quorum timestamp (${nextFloor} < ${priorFloor})`,
          witnessId: input.log.logId,
        },
      ];
    }
  }
  return null;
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

function checkLogEligibilityForWitnessing(
  log: typeof transparencyLogs.$inferSelect | undefined,
  logId: string,
  requiredWitnesses: number,
):
  | { readonly log: typeof transparencyLogs.$inferSelect; readonly ok: true }
  | { readonly ok: false; readonly result: WitnessCheckpointResult } {
  if (!log) {
    return {
      ok: false,
      result: skippedWitnessResult({
        logId,
        requiredWitnesses,
        status: "not_found",
        treeSize: 0,
      }),
    };
  }
  if (log.status !== "active" && log.status !== "frozen") {
    return {
      ok: false,
      result: skippedWitnessResult({
        logId: log.logId,
        requiredWitnesses,
        status: "skipped_inactive",
        treeSize: log.signedTreeSize,
      }),
    };
  }
  if (log.signedCheckpoint === null) {
    return {
      ok: false,
      result: skippedWitnessResult({
        logId: log.logId,
        requiredWitnesses,
        status: "skipped_unsigned",
        treeSize: 0,
      }),
    };
  }
  return { log, ok: true };
}

/**
 * Submits the log's latest signed checkpoint to its configured C2SP
 * `tlog-witness` quorum (`2M - N > f`), verifies every cosignature via Rust
 * `verifyC2spCosignatureLine`, enforces freshness and non-regressing timestamps
 * on quiet-log refreshes, and monotonically persists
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
  const [rawLog] = await db
    .select()
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, input.logId))
    .limit(1);

  const eligible = checkLogEligibilityForWitnessing(
    rawLog,
    input.logId,
    input.policy.requiredWitnesses,
  );
  if (!eligible.ok) {
    return eligible.result;
  }
  const { log } = eligible;

  const { noteBody, signedCheckpoint, signedNote } = assertWitnessableLogState(
    log,
    input.policy,
  );
  const quietLogRefresh =
    log.witnessedCheckpoint !== null &&
    log.witnessedTreeSize === signedCheckpoint.treeSize;
  const { verifiedCosignatures, witnessFailures } = await submitToWitnessQuorum(
    {
      db,
      fetchFn: input.fetchFn ?? fetch,
      initialOldSize: Math.min(
        log.witnessedTreeSize,
        signedCheckpoint.treeSize,
      ),
      logId: log.logId,
      minTimestampsByWitnessId: priorWitnessTimestampsById(
        log,
        signedCheckpoint.treeSize,
      ),
      noteBody,
      nowUnixSeconds: Math.floor(now.getTime() / 1000),
      policy: input.policy,
      signedNote,
      treeSize: signedCheckpoint.treeSize,
    },
  );
  const failureList = checkQuorumAcceptance({
    log,
    quietLogRefresh,
    requiredWitnesses: input.policy.requiredWitnesses,
    verifiedCosignatures,
    witnessFailures,
  });
  if (failureList !== null) {
    return {
      advanced: false,
      logId: log.logId,
      quietLogRefresh,
      quorumMet: false,
      requiredWitnesses: input.policy.requiredWitnesses,
      status: "quorum_failed",
      treeSize: signedCheckpoint.treeSize,
      verifiedCount: verifiedCosignatures.length,
      witnessFailures: failureList,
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
  readonly report?: TransparencyFailureReporter | undefined;
}): Promise<
  "failed" | "quiet_refresh" | "skipped" | "skipped_pq_only" | "witnessed"
> {
  if (input.c2spLogVkey === null && input.policy === undefined) {
    return "skipped_pq_only";
  }
  if (input.policy === undefined) {
    const error = new Error(
      `Missing transparency witness policy configuration for log '${input.logId}'`,
    );
    console.error(`[transparency.witness] ${error.message}`);
    input.report?.(error, "transparency.witness");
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
      const error = new Error(
        `Transparency log '${input.logId}' witness quorum failed (${outcome.verifiedCount}/${outcome.requiredWitnesses}): ${reasons}`,
      );
      console.error(`[transparency.witness] ${error.message}`);
      input.report?.(error, "transparency.witness");
      return "failed";
    }
    return "skipped";
  } catch (error) {
    console.error(`[transparency.witness] log '${input.logId}' failed:`, error);
    input.report?.(error, "transparency.witness");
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
    readonly report?: TransparencyFailureReporter | undefined;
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
      report: input.report,
    });
    if (result === "skipped_pq_only") skippedPqOnly += 1;
    else if (result === "failed") failed += 1;
    else if (result === "witnessed" || result === "quiet_refresh") {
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
