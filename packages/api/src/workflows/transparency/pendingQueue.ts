import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type TransparencyLeafKind,
  type TransparencyObjectTipState,
  transparencyLogEntries,
  transparencyLogObjectTips,
  transparencyLogPendingLeaves,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import { and, desc, eq, inArray, min, type SQL, sql } from "drizzle-orm";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import { parseCanonicalTransparencyLeaf } from "./leafParser";
import {
  type CanonicalTransparencyLeaf,
  deriveTransparencyLeafObjectKey,
  documentManifestObjectKey,
  transparencyLeafScope,
} from "./leafTypes";
import {
  computeTransparencyLeafHashFromCanonicalJson,
  prepareCanonicalTransparencyLeaf,
} from "./leafValidate";

export interface EnqueuedPendingLeafRecord {
  readonly leafHash: string;
  readonly objectKey: string;
  readonly pendingSeq: number;
}

export interface PendingLeafRow {
  readonly canonicalLeafJson: string;
  readonly leafHash: string;
  readonly leafKind: TransparencyLeafKind;
  readonly objectKey: string;
  readonly organizationId: string | null;
  readonly pendingSeq: number;
  readonly userId: string | null;
}

export function documentManifestKeyFromObjectKey(
  objectKey: string,
): string | null {
  const parts = objectKey.split(":");
  if (
    parts[0] === "manifest" &&
    parts[1] === "document" &&
    parts.length === 4
  ) {
    return objectKey;
  }
  if (
    (parts[0] === "dek" || parts[0] === "content") &&
    parts.length === 3 &&
    parts[1] &&
    parts[2]
  ) {
    return documentManifestObjectKey(parts[1], parts[2]);
  }
  if (
    parts[0] === "attachment-slot" &&
    parts.length === 4 &&
    parts[1] &&
    parts[2]
  ) {
    return documentManifestObjectKey(parts[1], parts[2]);
  }
  return null;
}

export async function resolvePriorPendingOrTipHash(
  executor: DatabaseSession,
  logId: string,
  objectKey: string,
  pendingHashField: "eventHash" | "writeHeaderHash",
): Promise<string | null> {
  const [latestPending] = await executor
    .select({
      canonicalLeafJson: transparencyLogPendingLeaves.canonicalLeafJson,
    })
    .from(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        eq(transparencyLogPendingLeaves.objectKey, objectKey),
        eq(transparencyLogPendingLeaves.status, "pending"),
      ),
    )
    .orderBy(desc(transparencyLogPendingLeaves.pendingSeq))
    .limit(1);

  if (latestPending) {
    const parsed: unknown = JSON.parse(latestPending.canonicalLeafJson);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      Object.hasOwn(parsed, pendingHashField)
    ) {
      const value: unknown = Reflect.get(parsed, pendingHashField);
      if (typeof value === "string") {
        return value;
      }
    }
  }

  const [tip] = await executor
    .select({ latestLineageHash: transparencyLogObjectTips.latestLineageHash })
    .from(transparencyLogObjectTips)
    .where(
      and(
        eq(transparencyLogObjectTips.logId, logId),
        eq(transparencyLogObjectTips.objectKey, objectKey),
      ),
    )
    .limit(1);
  return tip?.latestLineageHash ?? null;
}

export async function findFirstPendingTransparencyLeafSeq(
  executor: DatabaseSession,
  logId: string,
): Promise<number | null> {
  const [row] = await executor
    .select({ firstSeq: min(transparencyLogPendingLeaves.pendingSeq) })
    .from(transparencyLogPendingLeaves)
    .where(
      and(
        eq(transparencyLogPendingLeaves.logId, logId),
        eq(transparencyLogPendingLeaves.status, "pending"),
      ),
    );
  return row?.firstSeq ?? null;
}

/**
 * Lock-free transactional writer that validates canonical `v1` leaves and
 * appends them to `transparency_log_pending_leaves` inside the caller's
 * business transaction whenever `logId` is `active`.
 *
 * Joining `transparency_logs` with `FOR KEY SHARE` does not contend with other
 * concurrent writers or with the sequencer's `FOR NO KEY UPDATE`, yet
 * serializes with `freezeActiveTransparencyLogs`'s `FOR UPDATE` so a racing
 * write on an opted-out Worker re-checks `status = 'active'` under Read
 * Committed EvalPlanQual and inserts zero rows once frozen.
 */
export async function enqueuePendingTransparencyLeaves(
  executor: DatabaseSession,
  input: {
    readonly leaves: readonly CanonicalTransparencyLeaf[];
    readonly logId: string;
  },
): Promise<readonly EnqueuedPendingLeafRecord[]> {
  if (input.leaves.length === 0) {
    return [];
  }
  const prepared = await Promise.all(
    input.leaves.map((leaf) => prepareCanonicalTransparencyLeaf(leaf)),
  );
  const valuesSql = sql.join(
    prepared.map(
      (item, index) =>
        sql`(${index}::integer, ${item.objectKey}::text, ${item.leafKind}::text, ${item.leafHash}::text, ${item.canonicalLeafJson}::text, ${item.organizationId}::uuid, ${item.userId}::uuid)`,
    ),
    sql`, `,
  );
  const inserted = await executor.execute<{
    readonly leaf_hash: string;
    readonly object_key: string;
    readonly pending_seq: string | number;
  }>(sql`
    WITH active_log AS (
      SELECT log_id
      FROM transparency_logs
      WHERE log_id = ${input.logId} AND status = 'active'
      FOR KEY SHARE
    )
    INSERT INTO transparency_log_pending_leaves (
      log_id,
      object_key,
      leaf_kind,
      leaf_hash,
      canonical_leaf_json,
      organization_id,
      user_id,
      status
    )
    SELECT
      active_log.log_id,
      v.object_key,
      v.leaf_kind,
      v.leaf_hash,
      v.canonical_leaf_json,
      v.organization_id,
      v.user_id,
      'pending'
    FROM (VALUES ${valuesSql}) AS v(
      ord,
      object_key,
      leaf_kind,
      leaf_hash,
      canonical_leaf_json,
      organization_id,
      user_id
    )
    INNER JOIN active_log ON true
    ORDER BY v.ord
    RETURNING leaf_hash, object_key, pending_seq
  `);
  if (inserted.rows.length === 0) {
    const [existingLog] = await executor
      .select({ status: transparencyLogs.status })
      .from(transparencyLogs)
      .where(eq(transparencyLogs.logId, input.logId))
      .limit(1);
    if (!existingLog) {
      throw new Error(
        `Transparency log '${input.logId}' does not exist in transparency_logs`,
      );
    }
    const warningMessage = `[transparency.enqueue] skipped ${prepared.length} leaf(s) for non-active log '${input.logId}' (status='${existingLog.status}')`;
    console.warn(warningMessage);
    reportBackgroundFailure(new Error(warningMessage), "transparency.enqueue");
    return [];
  }
  return inserted.rows.map((row) => ({
    leafHash: String(row.leaf_hash),
    objectKey: String(row.object_key),
    pendingSeq: Number(row.pending_seq),
  }));
}

async function updatePendingLeafStatuses(
  tx: DatabaseSession,
  input: {
    readonly logId: string;
    readonly processedAt: Date;
    readonly setClause: SQL;
    readonly valueColumns: SQL;
    readonly valuesSql: SQL;
  },
): Promise<void> {
  const processedAtIso = input.processedAt.toISOString();
  await tx.execute(sql`
    UPDATE transparency_log_pending_leaves AS p
    SET ${input.setClause},
        processed_at = (${processedAtIso}::timestamptz AT TIME ZONE 'UTC')
    FROM (VALUES ${input.valuesSql}) AS v(${input.valueColumns})
    WHERE p.log_id = ${input.logId}
      AND p.pending_seq = v.pending_seq
      AND p.status = 'pending'
  `);
}

export async function markPendingLeavesSequenced(
  tx: DatabaseSession,
  logId: string,
  updates: readonly {
    readonly leafIndex: number;
    readonly pendingSeq: number;
  }[],
  processedAt: Date,
): Promise<void> {
  if (updates.length === 0) {
    return;
  }
  const valuesSql = sql.join(
    updates.map(
      (update) =>
        sql`(${update.pendingSeq}::bigint, ${update.leafIndex}::bigint)`,
    ),
    sql`, `,
  );
  await updatePendingLeafStatuses(tx, {
    logId,
    processedAt,
    setClause: sql`status = 'sequenced', sequenced_leaf_index = v.leaf_index`,
    valueColumns: sql`pending_seq, leaf_index`,
    valuesSql,
  });
}

export async function markPendingLeavesQuarantined(
  tx: DatabaseSession,
  logId: string,
  updates: readonly { readonly pendingSeq: number; readonly reason: string }[],
  processedAt: Date,
): Promise<void> {
  if (updates.length === 0) {
    return;
  }
  const valuesSql = sql.join(
    updates.map(
      (update) => sql`(${update.pendingSeq}::bigint, ${update.reason}::text)`,
    ),
    sql`, `,
  );
  await updatePendingLeafStatuses(tx, {
    logId,
    processedAt,
    setClause: sql`status = 'quarantined', quarantine_reason = v.reason`,
    valueColumns: sql`pending_seq, reason`,
    valuesSql,
  });
}

export interface BatchLookupContext {
  readonly committedLeafHashes: Set<string>;
  readonly quarantinedKeys: Set<string>;
  readonly tipsByKey: Map<string, TransparencyObjectTipState>;
}

export async function loadBatchLookupContext(
  tx: DatabaseSession,
  logId: string,
  pendingRows: readonly PendingLeafRow[],
): Promise<BatchLookupContext> {
  const lookupObjectKeys = new Set<string>();
  const batchLeafHashes = new Set<string>();
  for (const row of pendingRows) {
    lookupObjectKeys.add(row.objectKey);
    batchLeafHashes.add(row.leafHash);
    const docKey = documentManifestKeyFromObjectKey(row.objectKey);
    if (docKey !== null) {
      lookupObjectKeys.add(docKey);
    }
  }
  const keyList = [...lookupObjectKeys];
  const hashList = [...batchLeafHashes];

  const [tipRows, quarantinedRows, existingHashRows] = await Promise.all([
    tx
      .select({
        objectKey: transparencyLogObjectTips.objectKey,
        tipState: transparencyLogObjectTips.tipState,
      })
      .from(transparencyLogObjectTips)
      .where(
        and(
          eq(transparencyLogObjectTips.logId, logId),
          inArray(transparencyLogObjectTips.objectKey, keyList),
        ),
      ),
    tx
      .select({ objectKey: transparencyLogPendingLeaves.objectKey })
      .from(transparencyLogPendingLeaves)
      .where(
        and(
          eq(transparencyLogPendingLeaves.logId, logId),
          eq(transparencyLogPendingLeaves.status, "quarantined"),
          inArray(transparencyLogPendingLeaves.objectKey, keyList),
        ),
      )
      .groupBy(transparencyLogPendingLeaves.objectKey),
    tx
      .select({ leafHash: transparencyLogEntries.leafHash })
      .from(transparencyLogEntries)
      .where(
        and(
          eq(transparencyLogEntries.logId, logId),
          inArray(transparencyLogEntries.leafHash, hashList),
        ),
      ),
  ]);

  const tipsByKey = new Map<string, TransparencyObjectTipState>();
  for (const row of tipRows) {
    tipsByKey.set(row.objectKey, row.tipState);
  }
  return {
    committedLeafHashes: new Set(existingHashRows.map((row) => row.leafHash)),
    quarantinedKeys: new Set(quarantinedRows.map((row) => row.objectKey)),
    tipsByKey,
  };
}

export async function validatePendingLeafRow(
  row: PendingLeafRow,
): Promise<
  | { readonly leaf: CanonicalTransparencyLeaf; readonly ok: true }
  | { readonly ok: false; readonly reason: string }
> {
  const parsed = parseCanonicalTransparencyLeaf(row.canonicalLeafJson);
  if (!parsed.ok) {
    return { ok: false, reason: `${parsed.code}: ${parsed.reason}` };
  }
  const leaf = parsed.value;
  if (leaf.leafKind !== row.leafKind) {
    return {
      ok: false,
      reason: "object_mismatch: pending leafKind disagrees with canonical JSON",
    };
  }
  if (deriveTransparencyLeafObjectKey(leaf) !== row.objectKey) {
    return {
      ok: false,
      reason:
        "object_mismatch: pending objectKey disagrees with canonical JSON",
    };
  }
  const scope = transparencyLeafScope(leaf);
  if (
    scope.organizationId !== row.organizationId ||
    scope.userId !== row.userId
  ) {
    return {
      ok: false,
      reason: "object_mismatch: pending scope columns disagree with leaf JSON",
    };
  }
  const expectedHash = await computeTransparencyLeafHashFromCanonicalJson(
    row.canonicalLeafJson,
  );
  if (expectedHash !== row.leafHash) {
    return {
      ok: false,
      reason:
        "hash_mismatch: pending leafHash does not match framed canonical JSON",
    };
  }
  return { leaf, ok: true };
}
