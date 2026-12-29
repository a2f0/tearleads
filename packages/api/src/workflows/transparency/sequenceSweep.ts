import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  type TransparencyStoredCheckpoint,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import { and, asc, inArray } from "drizzle-orm";
import {
  type SignCheckpointFn,
  sequenceAndSignTransparencyLog,
} from "./checkpointSigner";
import type { TransparencyLogSigningKeyConfig } from "./config";
import { findFirstPendingTransparencyLeafSeq } from "./pendingQueue";
import type { QuarantinedPendingLeafEvent } from "./sequencer";

export type SequenceFailureReporter = (
  error: unknown,
  operation: ApiDiagnosticOperation,
) => void;

export function createQuarantinedLeafReporter(
  onQuarantinedLeaf?:
    | ((event: QuarantinedPendingLeafEvent) => void)
    | undefined,
  report?: SequenceFailureReporter | undefined,
): (event: QuarantinedPendingLeafEvent) => void {
  return (event) => {
    onQuarantinedLeaf?.(event);
    report?.(
      new Error(
        `Transparency leaf quarantined on '${event.logId}' (${event.objectKey}, pendingSeq=${event.pendingSeq}): ${event.reason}`,
      ),
      "transparency.sequence",
    );
  };
}

export interface TransparencySequenceSweepSummary {
  readonly failed: number;
  readonly logsExamined: number;
  readonly quarantinedLeaves: number;
  readonly sequencedLeaves: number;
  readonly signedLogs: number;
}

async function checkFrozenLogStrandedPending(input: {
  readonly db: ApiDatabase;
  readonly logId: string;
  readonly report?: SequenceFailureReporter | undefined;
}): Promise<number> {
  const pendingSeq = await findFirstPendingTransparencyLeafSeq(
    input.db,
    input.logId,
  );
  if (pendingSeq === null) {
    return 0;
  }
  const error = new Error(
    `Frozen transparency log '${input.logId}' has stranded pending leaves starting at pendingSeq=${pendingSeq}`,
  );
  console.error(`[transparency.sequence] ${error.message}`);
  input.report?.(error, "transparency.sequence");
  return 1;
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
  const strandedFailures =
    log.status === "frozen"
      ? await checkFrozenLogStrandedPending({
          db: input.db,
          logId: log.logId,
          report: input.report,
        })
      : 0;
  const needsSigning =
    log.sequencedTreeSize > log.signedTreeSize ||
    (log.signedTreeSize === 0 && log.signedCheckpoint === null);
  if (log.status === "frozen" && !needsSigning) {
    return {
      failed: strandedFailures,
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
      failed: strandedFailures + 1,
      quarantinedLeaves: 0,
      sequencedLeaves: 0,
      signedLogs: 0,
    };
  }
  const totals = { quarantinedLeaves: 0, sequencedLeaves: 0, signedLogs: 0 };
  try {
    const outcome = await sequenceAndSignTransparencyLog(input.db, {
      batchSize: input.batchSize,
      logId: log.logId,
      maxBatches: input.maxBatchesPerLog,
      now: input.now,
      onQuarantinedLeaf: input.handleQuarantinedLeaf,
      signCheckpoint: input.signCheckpoint,
      signingKey: input.signingKey,
      totals,
    });
    return {
      failed: strandedFailures + outcome.quarantinedEvents.length,
      quarantinedLeaves: outcome.quarantinedEvents.length,
      sequencedLeaves: outcome.sequencedCount,
      signedLogs: outcome.signResult.status === "signed" ? 1 : 0,
    };
  } catch (error) {
    console.error(`[transparency.sequence] log '${log.logId}' failed:`, error);
    input.report?.(error, "transparency.sequence");
    return {
      failed: strandedFailures + totals.quarantinedLeaves + 1,
      quarantinedLeaves: totals.quarantinedLeaves,
      sequencedLeaves: totals.sequencedLeaves,
      signedLogs: totals.signedLogs,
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

  const handleQuarantinedLeaf = createQuarantinedLeafReporter(
    input.onQuarantinedLeaf,
    input.report,
  );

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
