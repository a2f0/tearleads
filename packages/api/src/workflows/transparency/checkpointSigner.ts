import { createHash } from "node:crypto";
import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  type TransparencyStoredCheckpoint,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import {
  type SignedTransparencyCheckpointResult,
  type SignTransparencyCheckpointInput,
  signTransparencyCheckpoint,
  verifyTransparencyCheckpoint,
} from "@tearleads/crypto/transparency";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import { TransparencyCheckpointResponseSchema } from "@tearleads/validators/response";
import { and, asc, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { C2SP_ED25519_SIG_TYPE, parseC2spVkey } from "./c2spNote";
import type { TransparencyLogSigningKeyConfig } from "./config";
import {
  type QuarantinedPendingLeafEvent,
  sequenceTransparencyLogBatch,
} from "./sequencer";

const DEFAULT_MAX_DRAIN_BATCHES = 16;

export type SequenceFailureReporter = (
  error: unknown,
  operation: ApiDiagnosticOperation,
) => void;

export type SignCheckpointFn = (
  input: SignTransparencyCheckpointInput,
) => Promise<SignedTransparencyCheckpointResult>;

export interface SignFrontierResult {
  readonly advanced: boolean;
  readonly logId: string;
  readonly signedTreeSize: number;
  readonly status: "not_found" | "signed" | "skipped_inactive" | "up_to_date";
}

export interface SequenceAndSignLogResult {
  readonly batchesRun: number;
  readonly hasMorePending: boolean;
  readonly logId: string;
  readonly quarantinedEvents: readonly QuarantinedPendingLeafEvent[];
  readonly sequencedCount: number;
  readonly sequencedTreeSize: number;
  readonly signResult: SignFrontierResult;
}

export interface TransparencySequenceSweepSummary {
  readonly failed: number;
  readonly logsExamined: number;
  readonly quarantinedLeaves: number;
  readonly sequencedLeaves: number;
  readonly signedLogs: number;
}

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function resolveSigningMaterial(
  log: typeof transparencyLogs.$inferSelect,
  signingKey: TransparencyLogSigningKeyConfig,
): {
  readonly c2spEd25519Seed?: Uint8Array | undefined;
  readonly expectedC2spPublicKey?: Uint8Array | undefined;
} {
  if (signingKey.logId !== log.logId) {
    throw new Error(
      `Signing key logId '${signingKey.logId}' does not match log '${log.logId}'`,
    );
  }
  if (sha256HexBytes(signingKey.mlDsa87PublicKey) !== log.logKeyFingerprint) {
    throw new Error(
      `Configured ML-DSA-87 public key fingerprint does not match transparency log '${log.logId}'`,
    );
  }
  if (log.c2spLogVkey === null) {
    return {};
  }
  const parsedVkey = parseC2spVkey(log.c2spLogVkey);
  if (
    parsedVkey.sigType !== C2SP_ED25519_SIG_TYPE ||
    parsedVkey.keyName !== log.logId
  ) {
    throw new Error(
      `Stored c2spLogVkey on transparency log '${log.logId}' is invalid`,
    );
  }
  if (signingKey.c2spEd25519Seed === undefined) {
    throw new Error(
      `Transparency log '${log.logId}' declares c2spLogVkey but c2spEd25519Seed is missing`,
    );
  }
  return {
    c2spEd25519Seed: signingKey.c2spEd25519Seed,
    expectedC2spPublicKey: parsedVkey.publicKey,
  };
}

async function persistMonotonicSignedCheckpoint(input: {
  readonly checkpoint: TransparencyStoredCheckpoint;
  readonly db: ApiDatabase;
  readonly fallbackSignedTreeSize: number;
  readonly logId: string;
  readonly now: Date;
  readonly targetTreeSize: number;
}): Promise<SignFrontierResult> {
  const updated = await input.db
    .update(transparencyLogs)
    .set({
      signedCheckpoint: input.checkpoint,
      signedTreeSize: input.targetTreeSize,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(transparencyLogs.logId, input.logId),
        inArray(transparencyLogs.status, ["active", "frozen"]),
        or(
          lt(transparencyLogs.signedTreeSize, input.targetTreeSize),
          and(
            eq(transparencyLogs.signedTreeSize, 0),
            isNull(transparencyLogs.signedCheckpoint),
          ),
        ),
      ),
    )
    .returning({ signedTreeSize: transparencyLogs.signedTreeSize });

  const persistedSize = updated[0]?.signedTreeSize;
  if (persistedSize !== undefined) {
    return {
      advanced: true,
      logId: input.logId,
      signedTreeSize: persistedSize,
      status: "signed",
    };
  }
  const [current] = await input.db
    .select({ signedTreeSize: transparencyLogs.signedTreeSize })
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, input.logId))
    .limit(1);
  return {
    advanced: false,
    logId: input.logId,
    signedTreeSize: current?.signedTreeSize ?? input.fallbackSignedTreeSize,
    status: "up_to_date",
  };
}

/**
 * Signs the current committed `(sequencedTreeSize, sequencedLogRoot)` frontier
 * OUTSIDE any database row lock and persists `(signedTreeSize, signedCheckpoint)`
 * monotonically via a conditional `UPDATE` so concurrent signers can never
 * regress `signedTreeSize` and crashes between sequencing and signing recover
 * automatically.
 */
export async function signTransparencyLogFrontier(
  db: ApiDatabase,
  input: {
    readonly logId: string;
    readonly now?: Date | undefined;
    readonly signCheckpoint?: SignCheckpointFn | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig;
  },
): Promise<SignFrontierResult> {
  const now = input.now ?? new Date();
  const signFn = input.signCheckpoint ?? signTransparencyCheckpoint;

  const [log] = await db
    .select()
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, input.logId))
    .limit(1);

  if (!log) {
    return {
      advanced: false,
      logId: input.logId,
      signedTreeSize: 0,
      status: "not_found",
    };
  }
  if (log.status !== "active" && log.status !== "frozen") {
    return {
      advanced: false,
      logId: log.logId,
      signedTreeSize: log.signedTreeSize,
      status: "skipped_inactive",
    };
  }
  const needsInitialZeroSign =
    log.signedTreeSize === 0 && log.signedCheckpoint === null;
  if (log.sequencedTreeSize <= log.signedTreeSize && !needsInitialZeroSign) {
    return {
      advanced: false,
      logId: log.logId,
      signedTreeSize: log.signedTreeSize,
      status: "up_to_date",
    };
  }

  const { c2spEd25519Seed, expectedC2spPublicKey } = resolveSigningMaterial(
    log,
    input.signingKey,
  );
  const targetTreeSize = log.sequencedTreeSize;
  const signed = await signFn({
    ...(c2spEd25519Seed === undefined ? {} : { c2spEd25519Seed }),
    issuedAt: now.toISOString(),
    logId: log.logId,
    logMlDsa87PublicKey: input.signingKey.mlDsa87PublicKey,
    logMlDsa87SecretKey: input.signingKey.mlDsa87SecretKey,
    logRoot: log.sequencedLogRoot,
    treeSize: targetTreeSize,
  });

  if (expectedC2spPublicKey !== undefined) {
    const verified = await verifyTransparencyCheckpoint({
      c2spEd25519PublicKey: expectedC2spPublicKey,
      checkpointJson: signed.checkpointJson,
      logMlDsa87PublicKey: input.signingKey.mlDsa87PublicKey,
    });
    if (!verified.ok) {
      throw new Error(
        `Signed checkpoint failed self-verification for '${log.logId}': ${verified.error.code}`,
      );
    }
  }

  const parsedCheckpoint: TransparencyStoredCheckpoint =
    TransparencyCheckpointResponseSchema.parse(
      JSON.parse(signed.checkpointJson),
    );
  return persistMonotonicSignedCheckpoint({
    checkpoint: parsedCheckpoint,
    db,
    fallbackSignedTreeSize: log.signedTreeSize,
    logId: log.logId,
    now,
    targetTreeSize,
  });
}

/**
 * Drains pending leaves for one transparency log (bounded by `maxBatches`) and
 * signs its committed frontier outside any DB lock (including crash recovery
 * when `sequencedTreeSize > signedTreeSize` with zero pending rows).
 */
export async function sequenceAndSignTransparencyLog(
  db: ApiDatabase,
  input: {
    readonly batchSize?: number | undefined;
    readonly logId: string;
    readonly maxBatches?: number | undefined;
    readonly now?: Date | undefined;
    readonly onQuarantinedLeaf?:
      | ((event: QuarantinedPendingLeafEvent) => void)
      | undefined;
    readonly signCheckpoint?: SignCheckpointFn | undefined;
    readonly signingKey: TransparencyLogSigningKeyConfig;
  },
): Promise<SequenceAndSignLogResult> {
  const maxBatches = Math.max(1, input.maxBatches ?? DEFAULT_MAX_DRAIN_BATCHES);
  let batchesRun = 0;
  let hasMorePending = false;
  let sequencedCount = 0;
  let sequencedTreeSize = 0;
  const quarantinedEvents: QuarantinedPendingLeafEvent[] = [];

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const batchResult = await sequenceTransparencyLogBatch(db, {
      batchSize: input.batchSize,
      logId: input.logId,
      now: input.now,
      onQuarantinedLeaf: input.onQuarantinedLeaf,
    });
    batchesRun += 1;
    if (batchResult.status === "not_found") {
      break;
    }
    sequencedCount += batchResult.sequencedCount;
    sequencedTreeSize = batchResult.sequencedTreeSize;
    quarantinedEvents.push(...batchResult.quarantinedEvents);
    hasMorePending = batchResult.hasMore;
    if (batchResult.status !== "sequenced" || !batchResult.hasMore) {
      break;
    }
  }

  const signResult = await signTransparencyLogFrontier(db, {
    logId: input.logId,
    now: input.now,
    signCheckpoint: input.signCheckpoint,
    signingKey: input.signingKey,
  });

  return {
    batchesRun,
    hasMorePending,
    logId: input.logId,
    quarantinedEvents,
    sequencedCount,
    sequencedTreeSize,
    signResult,
  };
}

async function runSequenceSweepForLog(input: {
  readonly batchSize?: number | undefined;
  readonly db: ApiDatabase;
  readonly handleQuarantinedLeaf: (event: QuarantinedPendingLeafEvent) => void;
  readonly log: {
    readonly logId: string;
    readonly sequencedTreeSize: number;
    readonly signedCheckpoint: TransparencyStoredCheckpoint | null;
    readonly signedTreeSize: number;
    readonly status: string;
  };
  readonly maxBatchesPerLog?: number | undefined;
  readonly now?: Date | undefined;
  readonly report?: SequenceFailureReporter | undefined;
  readonly signCheckpoint?: SignCheckpointFn | undefined;
  readonly signingKey: TransparencyLogSigningKeyConfig | undefined;
}): Promise<{
  readonly failed: number;
  readonly quarantinedLeaves: number;
  readonly sequencedLeaves: number;
  readonly signedLogs: number;
}> {
  const { log } = input;
  const needsSigning =
    log.sequencedTreeSize > log.signedTreeSize ||
    (log.signedTreeSize === 0 && log.signedCheckpoint === null);
  if (log.status === "frozen" && !needsSigning) {
    return {
      failed: 0,
      quarantinedLeaves: 0,
      sequencedLeaves: 0,
      signedLogs: 0,
    };
  }
  if (input.signingKey === undefined) {
    const error = new Error(
      `Missing transparency signing key configuration for log '${log.logId}'`,
    );
    console.error(`[transparency.sequence] ${error.message}`);
    input.report?.(error, "transparency.sequence");
    return {
      failed: 1,
      quarantinedLeaves: 0,
      sequencedLeaves: 0,
      signedLogs: 0,
    };
  }
  try {
    const outcome = await sequenceAndSignTransparencyLog(input.db, {
      batchSize: input.batchSize,
      logId: log.logId,
      maxBatches: input.maxBatchesPerLog,
      now: input.now,
      onQuarantinedLeaf: input.handleQuarantinedLeaf,
      signCheckpoint: input.signCheckpoint,
      signingKey: input.signingKey,
    });
    return {
      failed: outcome.quarantinedEvents.length,
      quarantinedLeaves: outcome.quarantinedEvents.length,
      sequencedLeaves: outcome.sequencedCount,
      signedLogs: outcome.signResult.advanced ? 1 : 0,
    };
  } catch (error) {
    console.error(`[transparency.sequence] log '${log.logId}' failed:`, error);
    input.report?.(error, "transparency.sequence");
    return {
      failed: 1,
      quarantinedLeaves: 0,
      sequencedLeaves: 0,
      signedLogs: 0,
    };
  }
}

/**
 * Scheduled maintenance sweep: drains pending leaves on all `active` logs and
 * recovers/signs any `active` or `frozen` log whose `sequencedTreeSize` leads
 * `signedTreeSize` (or whose initial size-0 checkpoint is unsigned).
 */
export async function runTransparencySequenceAndSignSweep(
  db: ApiDatabase,
  input: {
    readonly batchSize?: number | undefined;
    readonly logIds?: readonly string[] | undefined;
    readonly maxBatchesPerLog?: number | undefined;
    readonly now?: Date | undefined;
    readonly onQuarantinedLeaf?:
      | ((event: QuarantinedPendingLeafEvent) => void)
      | undefined;
    readonly report?: SequenceFailureReporter | undefined;
    readonly signCheckpoint?: SignCheckpointFn | undefined;
    readonly signingKeysByLogId: ReadonlyMap<
      string,
      TransparencyLogSigningKeyConfig
    >;
  },
): Promise<TransparencySequenceSweepSummary> {
  if (input.logIds !== undefined && input.logIds.length === 0) {
    return {
      failed: 0,
      logsExamined: 0,
      quarantinedLeaves: 0,
      sequencedLeaves: 0,
      signedLogs: 0,
    };
  }
  const whereClause =
    input.logIds === undefined
      ? inArray(transparencyLogs.status, ["active", "frozen"])
      : and(
          inArray(transparencyLogs.status, ["active", "frozen"]),
          inArray(transparencyLogs.logId, [...input.logIds]),
        );

  const logs = await db
    .select({
      logId: transparencyLogs.logId,
      sequencedTreeSize: transparencyLogs.sequencedTreeSize,
      signedCheckpoint: transparencyLogs.signedCheckpoint,
      signedTreeSize: transparencyLogs.signedTreeSize,
      status: transparencyLogs.status,
    })
    .from(transparencyLogs)
    .where(whereClause)
    .orderBy(asc(transparencyLogs.logId));

  const handleQuarantinedLeaf = (event: QuarantinedPendingLeafEvent) => {
    input.onQuarantinedLeaf?.(event);
    input.report?.(
      new Error(
        `Transparency leaf quarantined on '${event.logId}' (${event.objectKey}, pendingSeq=${event.pendingSeq}): ${event.reason}`,
      ),
      "transparency.sequence",
    );
  };

  let failed = 0;
  let quarantinedLeaves = 0;
  let sequencedLeaves = 0;
  let signedLogs = 0;

  for (const log of logs) {
    const step = await runSequenceSweepForLog({
      batchSize: input.batchSize,
      db,
      handleQuarantinedLeaf,
      log,
      maxBatchesPerLog: input.maxBatchesPerLog,
      now: input.now,
      report: input.report,
      signCheckpoint: input.signCheckpoint,
      signingKey: input.signingKeysByLogId.get(log.logId),
    });
    failed += step.failed;
    quarantinedLeaves += step.quarantinedLeaves;
    sequencedLeaves += step.sequencedLeaves;
    signedLogs += step.signedLogs;
  }

  return {
    failed,
    logsExamined: logs.length,
    quarantinedLeaves,
    sequencedLeaves,
    signedLogs,
  };
}
