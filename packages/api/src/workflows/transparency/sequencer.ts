import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  type TransparencyLeafKind,
  type TransparencyLogStatus,
  type TransparencyObjectTipState,
  transparencyLogEntries,
  transparencyLogObjectTips,
  transparencyLogPendingLeaves,
  transparencyLogs,
  transparencyLogTiles,
} from "@tearleads/api-shared/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  type CanonicalTransparencyLeaf,
  documentManifestObjectKey,
  documentScopeOfTransparencyLeaf,
  isTerminalTransparencyLeafKind,
  transparencyLeafCommitmentHash,
  transparencyLeafPrevHash,
} from "./leafTypes";
import { advanceObjectLineageTip, validatePostGenesisLineage } from "./lineage";
import {
  type BatchLookupContext,
  documentManifestKeyFromObjectKey,
  loadBatchLookupContext,
  markPendingLeavesQuarantined,
  markPendingLeavesSequenced,
  type PendingLeafRow,
  validatePendingLeafRow,
} from "./pendingQueue";
import {
  appendLeafHashesToTiles,
  requiredTilesForAppend,
} from "./tileAppender";
import { loadTransparencyTilesByCoordinates } from "./tileStore";

const DEFAULT_SEQUENCER_BATCH_SIZE = 256;
const MAX_SEQUENCER_BATCH_SIZE = 1024;

export interface QuarantinedPendingLeafEvent {
  readonly leafHash: string;
  readonly leafKind: TransparencyLeafKind;
  readonly logId: string;
  readonly objectKey: string;
  readonly pendingSeq: number;
  readonly reason: string;
}

interface SequenceBatchCommon {
  readonly logId: string;
  readonly quarantinedEvents: readonly QuarantinedPendingLeafEvent[];
  readonly sequencedLogRoot: string;
  readonly sequencedTreeSize: number;
  readonly signedCheckpointPresent: boolean;
  readonly signedTreeSize: number;
}

export type SequenceBatchResult =
  | {
      readonly logId: string;
      readonly status: "not_found";
    }
  | (SequenceBatchCommon & {
      readonly hasMore: false;
      readonly logStatus: TransparencyLogStatus;
      readonly sequencedCount: 0;
      readonly status: "skipped_inactive";
    })
  | (SequenceBatchCommon & {
      readonly hasMore: boolean;
      readonly logStatus: "active";
      readonly sequencedCount: number;
      readonly status: "sequenced";
    });

interface EvaluatedBatch {
  readonly acceptedLeafHashes: readonly string[];
  readonly dirtyTips: ReadonlyMap<
    string,
    typeof transparencyLogObjectTips.$inferInsert
  >;
  readonly entriesToInsert: readonly (typeof transparencyLogEntries.$inferInsert)[];
  readonly quarantinedEvents: readonly QuarantinedPendingLeafEvent[];
  readonly quarantineUpdates: readonly {
    readonly pendingSeq: number;
    readonly reason: string;
  }[];
  readonly sequencedUpdates: readonly {
    readonly leafIndex: number;
    readonly pendingSeq: number;
  }[];
}

const EMPTY_QUARANTINED_EVENTS: readonly QuarantinedPendingLeafEvent[] = [];

function skippedOrIdleBatchResult(
  log: typeof transparencyLogs.$inferSelect,
  status: "sequenced" | "skipped_inactive",
): SequenceBatchResult {
  const shared = {
    logId: log.logId,
    quarantinedEvents: EMPTY_QUARANTINED_EVENTS,
    sequencedLogRoot: log.sequencedLogRoot,
    sequencedTreeSize: log.sequencedTreeSize,
    signedCheckpointPresent: log.signedCheckpoint !== null,
    signedTreeSize: log.signedTreeSize,
  };
  return status === "sequenced" && log.status === "active"
    ? {
        ...shared,
        hasMore: false,
        logStatus: "active",
        sequencedCount: 0,
        status: "sequenced",
      }
    : {
        ...shared,
        hasMore: false,
        logStatus: log.status,
        sequencedCount: 0,
        status: "skipped_inactive",
      };
}

async function evaluateSinglePendingRow(
  row: PendingLeafRow,
  context: BatchLookupContext,
): Promise<
  | {
      readonly leaf: CanonicalTransparencyLeaf;
      readonly nextTip: TransparencyObjectTipState;
      readonly ok: true;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const docManifestKey = documentManifestKeyFromObjectKey(row.objectKey);
  if (
    context.quarantinedKeys.has(row.objectKey) ||
    (docManifestKey !== null && context.quarantinedKeys.has(docManifestKey))
  ) {
    return {
      ok: false,
      reason:
        "quarantined_lineage: prior leaf for objectKey or parent document is quarantined",
    };
  }
  const validated = await validatePendingLeafRow(row);
  if (!validated.ok) {
    return validated;
  }
  if (context.committedLeafHashes.has(row.leafHash)) {
    return {
      ok: false,
      reason:
        "duplicate_entry: leafHash is already committed in this transparency log",
    };
  }
  const { leaf } = validated;
  const docScope = documentScopeOfTransparencyLeaf(leaf);
  const docTip =
    docScope === null
      ? undefined
      : context.tipsByKey.get(
          documentManifestObjectKey(
            docScope.organizationId,
            docScope.documentId,
          ),
        );
  const isDocumentPurged =
    docTip?.kind === "terminal" && docTip.leafKind === "purge_proof";
  const priorTip = context.tipsByKey.get(row.objectKey);
  const lineageCheck = validatePostGenesisLineage(
    priorTip,
    leaf,
    isDocumentPurged,
  );
  if (!lineageCheck.ok) {
    return {
      ok: false,
      reason: `${lineageCheck.code}: ${lineageCheck.reason}`,
    };
  }
  return {
    leaf,
    nextTip: advanceObjectLineageTip(priorTip, leaf),
    ok: true,
  };
}

async function evaluatePendingBatch(input: {
  readonly context: BatchLookupContext;
  readonly logId: string;
  readonly now: Date;
  readonly pendingRows: readonly PendingLeafRow[];
  readonly startLeafIndex: number;
}): Promise<EvaluatedBatch> {
  const acceptedLeafHashes: string[] = [];
  const entriesToInsert: (typeof transparencyLogEntries.$inferInsert)[] = [];
  const dirtyTips = new Map<
    string,
    typeof transparencyLogObjectTips.$inferInsert
  >();
  const sequencedUpdates: {
    readonly leafIndex: number;
    readonly pendingSeq: number;
  }[] = [];
  const quarantineUpdates: {
    readonly pendingSeq: number;
    readonly reason: string;
  }[] = [];
  const quarantinedEvents: QuarantinedPendingLeafEvent[] = [];

  let nextLeafIndex = input.startLeafIndex;
  for (const row of input.pendingRows) {
    const decision = await evaluateSinglePendingRow(row, input.context);
    if (!decision.ok) {
      input.context.quarantinedKeys.add(row.objectKey);
      quarantineUpdates.push({
        pendingSeq: row.pendingSeq,
        reason: decision.reason,
      });
      quarantinedEvents.push({
        leafHash: row.leafHash,
        leafKind: row.leafKind,
        logId: input.logId,
        objectKey: row.objectKey,
        pendingSeq: row.pendingSeq,
        reason: decision.reason,
      });
      continue;
    }

    const leafIndex = nextLeafIndex;
    nextLeafIndex += 1;
    const { leaf, nextTip } = decision;
    const isTerminal = isTerminalTransparencyLeafKind(leaf.leafKind);
    const lineageHash = transparencyLeafCommitmentHash(leaf);

    input.context.tipsByKey.set(row.objectKey, nextTip);
    input.context.committedLeafHashes.add(row.leafHash);
    acceptedLeafHashes.push(row.leafHash);
    entriesToInsert.push({
      canonicalLeafJson: row.canonicalLeafJson,
      isTerminal,
      leafHash: row.leafHash,
      leafIndex,
      leafKind: leaf.leafKind,
      lineageHash,
      logId: input.logId,
      objectKey: row.objectKey,
      organizationId: row.organizationId,
      prevHash: transparencyLeafPrevHash(leaf),
      sequencedAt: input.now,
      userId: row.userId,
    });
    dirtyTips.set(row.objectKey, {
      isTerminal,
      latestLeafIndex: leafIndex,
      latestLeafKind: leaf.leafKind,
      latestLineageHash: lineageHash,
      logId: input.logId,
      objectKey: row.objectKey,
      tipState: nextTip,
      updatedAt: input.now,
    });
    sequencedUpdates.push({ leafIndex, pendingSeq: row.pendingSeq });
  }

  return {
    acceptedLeafHashes,
    dirtyTips,
    entriesToInsert,
    quarantinedEvents,
    quarantineUpdates,
    sequencedUpdates,
  };
}

async function persistAcceptedBatch(input: {
  readonly evaluated: EvaluatedBatch;
  readonly log: typeof transparencyLogs.$inferSelect;
  readonly now: Date;
  readonly tx: DatabaseSession;
}): Promise<{ readonly nextLogRoot: string; readonly nextTreeSize: number }> {
  const { evaluated, log, now, tx } = input;
  if (evaluated.acceptedLeafHashes.length === 0) {
    return {
      nextLogRoot: log.sequencedLogRoot,
      nextTreeSize: log.sequencedTreeSize,
    };
  }
  const requiredCoords = requiredTilesForAppend(
    log.sequencedTreeSize,
    evaluated.acceptedLeafHashes.length,
  );
  const existingTiles = await loadTransparencyTilesByCoordinates(
    tx,
    log.logId,
    requiredCoords,
  );
  const appended = appendLeafHashesToTiles(
    log.sequencedTreeSize,
    existingTiles,
    evaluated.acceptedLeafHashes,
  );

  await tx
    .insert(transparencyLogEntries)
    .values([...evaluated.entriesToInsert]);
  await tx
    .insert(transparencyLogObjectTips)
    .values([...evaluated.dirtyTips.values()])
    .onConflictDoUpdate({
      set: {
        isTerminal: sql`excluded.is_terminal`,
        latestLeafIndex: sql`excluded.latest_leaf_index`,
        latestLeafKind: sql`excluded.latest_leaf_kind`,
        latestLineageHash: sql`excluded.latest_lineage_hash`,
        tipState: sql`excluded.tip_state`,
        updatedAt: now,
      },
      target: [
        transparencyLogObjectTips.logId,
        transparencyLogObjectTips.objectKey,
      ],
    });
  await tx
    .insert(transparencyLogTiles)
    .values(
      appended.updatedTiles.map((tile) => ({
        hashesHex: tile.hashesHex,
        logId: log.logId,
        tileIndex: tile.tileIndex,
        tileLevel: tile.tileLevel,
        tileWidth: tile.tileWidth,
        updatedAt: now,
      })),
    )
    .onConflictDoUpdate({
      set: {
        hashesHex: sql`excluded.hashes_hex`,
        tileWidth: sql`excluded.tile_width`,
        updatedAt: now,
      },
      target: [
        transparencyLogTiles.logId,
        transparencyLogTiles.tileLevel,
        transparencyLogTiles.tileIndex,
      ],
    });
  await tx
    .update(transparencyLogs)
    .set({
      sequencedLogRoot: appended.newLogRoot,
      sequencedTreeSize: appended.newTreeSize,
      updatedAt: now,
    })
    .where(eq(transparencyLogs.logId, log.logId));

  return {
    nextLogRoot: appended.newLogRoot,
    nextTreeSize: appended.newTreeSize,
  };
}

async function runSequencerTransaction(input: {
  readonly batchSize: number;
  readonly logId: string;
  readonly now: Date;
  readonly tx: DatabaseSession;
}): Promise<SequenceBatchResult> {
  const { tx, logId, batchSize, now } = input;
  const [log] = await tx
    .select()
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, logId))
    .for("no key update")
    .limit(1);

  if (!log) {
    return { logId, status: "not_found" };
  }
  if (log.status !== "active") {
    return skippedOrIdleBatchResult(log, "skipped_inactive");
  }
  if (log.sequencedTreeSize < log.genesisTreeSize) {
    throw new Error(
      `Active transparency log ${log.logId} sequencedTreeSize (${log.sequencedTreeSize}) precedes genesisTreeSize (${log.genesisTreeSize})`,
    );
  }

  const fetched = await tx
    .select({
      canonicalLeafJson: transparencyLogPendingLeaves.canonicalLeafJson,
      leafHash: transparencyLogPendingLeaves.leafHash,
      leafKind: transparencyLogPendingLeaves.leafKind,
      objectKey: transparencyLogPendingLeaves.objectKey,
      organizationId: transparencyLogPendingLeaves.organizationId,
      pendingSeq: transparencyLogPendingLeaves.pendingSeq,
      userId: transparencyLogPendingLeaves.userId,
    })
    .from(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, log.logId),
        eq(transparencyLogPendingLeaves.status, "pending"),
      ),
    )
    .orderBy(asc(transparencyLogPendingLeaves.pendingSeq))
    .limit(batchSize + 1);

  const hasMore = fetched.length > batchSize;
  const pendingRows = hasMore ? fetched.slice(0, batchSize) : fetched;
  if (pendingRows.length === 0) {
    return skippedOrIdleBatchResult(log, "sequenced");
  }

  const context = await loadBatchLookupContext(tx, log.logId, pendingRows);
  const evaluated = await evaluatePendingBatch({
    context,
    logId: log.logId,
    now,
    pendingRows,
    startLeafIndex: log.sequencedTreeSize,
  });
  const { nextTreeSize, nextLogRoot } = await persistAcceptedBatch({
    evaluated,
    log,
    now,
    tx,
  });
  await markPendingLeavesSequenced(
    tx,
    log.logId,
    evaluated.sequencedUpdates,
    now,
  );
  await markPendingLeavesQuarantined(
    tx,
    log.logId,
    evaluated.quarantineUpdates,
    now,
  );

  return {
    hasMore,
    logId: log.logId,
    logStatus: log.status,
    quarantinedEvents: evaluated.quarantinedEvents,
    sequencedCount: evaluated.acceptedLeafHashes.length,
    sequencedLogRoot: nextLogRoot,
    sequencedTreeSize: nextTreeSize,
    signedCheckpointPresent: log.signedCheckpoint !== null,
    signedTreeSize: log.signedTreeSize,
    status: "sequenced",
  };
}

/**
 * Drains one bounded batch of `transparency_log_pending_leaves` under a
 * short-lived `FOR NO KEY UPDATE` lock on `transparency_logs`, appends valid
 * leaves to `transparency_log_entries`, advances `transparency_log_object_tips`
 * and height-8 `transparency_log_tiles`, quarantines invalid/conflicting
 * lineages without stalling independent `objectKey`s, and commits to release
 * the DB lock BEFORE any checkpoint signing occurs.
 */
export async function sequenceTransparencyLogBatch(
  db: ApiDatabase,
  input: {
    readonly batchSize?: number | undefined;
    readonly logId: string;
    readonly now?: Date | undefined;
    readonly onQuarantinedLeaf?:
      | ((event: QuarantinedPendingLeafEvent) => void)
      | undefined;
  },
): Promise<SequenceBatchResult> {
  const batchSize = Math.min(
    Math.max(1, input.batchSize ?? DEFAULT_SEQUENCER_BATCH_SIZE),
    MAX_SEQUENCER_BATCH_SIZE,
  );
  const now = input.now ?? new Date();
  const result = await db.transaction((tx) =>
    runSequencerTransaction({ batchSize, logId: input.logId, now, tx }),
  );

  if (result.status !== "not_found") {
    for (const event of result.quarantinedEvents) {
      console.error(
        `[transparency.quarantine] log=${event.logId} pendingSeq=${event.pendingSeq} objectKey=${event.objectKey} kind=${event.leafKind}: ${event.reason}`,
      );
      input.onQuarantinedLeaf?.(event);
    }
  }
  return result;
}
