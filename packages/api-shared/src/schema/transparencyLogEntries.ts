import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import {
  type TransparencyLeafKind,
  transparencyLogs,
} from "./transparencyLogs";

/** Processing state of one queued pending transparency leaf. */
export type TransparencyPendingLeafStatus =
  "pending" | "sequenced" | "quarantined";

/**
 * Lock-free transactional pending-leaf queue for the transparency log (`#3771`).
 *
 * Authoritative business transactions (registration, device-state commits,
 * principal policy commits, access manifest transitions, content-key bundles,
 * attachment slot binds/detaches, and client-signed purges) insert validated
 * canonical `v1` leaf preimages here without acquiring a global log lock. A
 * separate short-lived sequencer transaction drains `status = 'pending'` rows
 * in strict `pendingSeq` order per `logId`, appending valid leaves to
 * `transparency_log_entries` and marking any lineage-violating leaf
 * `quarantined` so independent `objectKey`s continue progressing without global
 * log DoS while reads for the quarantined `objectKey` fail closed.
 *
 * Columns:
 * - `pendingSeq`: Database-assigned monotonic identity sequence preserving
 *   causal write order without global locking. Primary key.
 * - `logId`: Target transparency log (`transparency_logs.log_id`).
 * - `leafKind`: Canonical `v1` leaf kind (`root_identity_pop`,
 *   `user_device_state_head`, `principal_policy_head`, `access_manifest_head`,
 *   `document_content_key_bundle`, `attachment_binding_event`, `purge_proof`,
 *   or `document_content_head`).
 * - `objectKey`: Canonical `v1` object key derived from the leaf payload.
 * - `organizationId`: Owning organization id for org-scoped leaf kinds; `null`
 *   for global user-scoped leaves (`root_identity_pop`,
 *   `user_device_state_head`).
 * - `userId`: Owning user id for global user-scoped leaves; `null` for
 *   org-scoped leaf kinds.
 * - `leafHash`: 64-character lowercase hex RFC 6962 leaf digest
 *   (`SHA-256(0x00 || canonicalLeafFrameBytes)`).
 * - `canonicalLeafJson`: Exact canonical UTF-8 JSON leaf payload text (stored
 *   as `text` rather than `jsonb` so key order and number formatting stay
 *   byte-exact).
 * - `status`: Queue state (`pending`, `sequenced`, or `quarantined`).
 * - `sequencedLeafIndex`: Assigned dense `leaf_index` in
 *   `transparency_log_entries` once `status = 'sequenced'`; `null` otherwise.
 * - `quarantineReason`: Diagnostic refusal code/message when
 *   `status = 'quarantined'`; `null` otherwise.
 * - `enqueuedAt`: Timestamp when the committing business transaction inserted
 *   the row.
 * - `processedAt`: Timestamp when the sequencer marked the row `sequenced` or
 *   `quarantined`; `null` while `pending`.
 *
 * Indexes:
 * - `transparency_log_pending_leaves_drain_idx` backs O(batch) sequencer drains
 *   over `status = 'pending'` rows in `(logId, pendingSeq)` order.
 * - `transparency_log_pending_leaves_object_pending_idx` lets read-your-writes
 *   detect pending leaves for a specific `(logId, objectKey)`.
 * - `transparency_log_pending_leaves_quarantined_idx` backs fail-closed reads
 *   and operator alerts for quarantined `(logId, objectKey)` lineages.
 */
export const transparencyLogPendingLeaves = pgTable(
  "transparency_log_pending_leaves",
  {
    pendingSeq: bigint("pending_seq", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    logId: text("log_id")
      .notNull()
      .references(() => transparencyLogs.logId, { onDelete: "restrict" }),
    leafKind: text("leaf_kind").$type<TransparencyLeafKind>().notNull(),
    objectKey: text("object_key").notNull(),
    organizationId: uuid("organization_id"),
    userId: uuid("user_id"),
    leafHash: text("leaf_hash").notNull(),
    canonicalLeafJson: text("canonical_leaf_json").notNull(),
    status: text("status")
      .$type<TransparencyPendingLeafStatus>()
      .notNull()
      .default("pending"),
    sequencedLeafIndex: bigint("sequenced_leaf_index", { mode: "number" }),
    quarantineReason: text("quarantine_reason"),
    enqueuedAt: timestamp("enqueued_at").defaultNow().notNull(),
    processedAt: timestamp("processed_at"),
  },
  (table) => [
    index("transparency_log_pending_leaves_drain_idx")
      .on(table.logId, table.pendingSeq)
      .where(sql`${table.status} = 'pending'`),
    index("transparency_log_pending_leaves_object_pending_idx")
      .on(table.logId, table.objectKey, table.pendingSeq)
      .where(sql`${table.status} = 'pending'`),
    index("transparency_log_pending_leaves_quarantined_idx")
      .on(table.logId, table.objectKey, table.pendingSeq)
      .where(sql`${table.status} = 'quarantined'`),
    check(
      "transparency_log_pending_leaves_kind_check",
      sql`${table.leafKind} IN ('root_identity_pop', 'user_device_state_head', 'principal_policy_head', 'access_manifest_head', 'document_content_key_bundle', 'attachment_binding_event', 'purge_proof', 'document_content_head')`,
    ),
    check(
      "transparency_log_pending_leaves_object_key_non_empty",
      sql`char_length(${table.objectKey}) >= 1`,
    ),
    check(
      "transparency_log_pending_leaves_leaf_hash_hex",
      sql`${table.leafHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "transparency_log_pending_leaves_json_non_empty",
      sql`char_length(${table.canonicalLeafJson}) >= 2`,
    ),
    check(
      "transparency_log_pending_leaves_scope_check",
      sql`(${table.leafKind} IN ('root_identity_pop', 'user_device_state_head') AND ${table.userId} IS NOT NULL AND ${table.organizationId} IS NULL) OR (${table.leafKind} NOT IN ('root_identity_pop', 'user_device_state_head') AND ${table.organizationId} IS NOT NULL AND ${table.userId} IS NULL)`,
    ),
    check(
      "transparency_log_pending_leaves_status_check",
      sql`(${table.status} = 'pending' AND ${table.sequencedLeafIndex} IS NULL AND ${table.quarantineReason} IS NULL AND ${table.processedAt} IS NULL) OR (${table.status} = 'sequenced' AND ${table.sequencedLeafIndex} IS NOT NULL AND ${table.sequencedLeafIndex} >= 0 AND ${table.sequencedLeafIndex} <= 9007199254740991 AND ${table.quarantineReason} IS NULL AND ${table.processedAt} IS NOT NULL) OR (${table.status} = 'quarantined' AND ${table.sequencedLeafIndex} IS NULL AND ${table.quarantineReason} IS NOT NULL AND char_length(${table.quarantineReason}) >= 1 AND ${table.processedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * Dense, immutable append-only Merkle log entries (`0..sequencedTreeSize - 1`)
 * for each transparency log (`#3771`).
 *
 * Every row stores the exact canonical `v1` leaf payload (`text`, preserving
 * UTF-16 key order and canonical number formatting) alongside its RFC 6962
 * `leafHash`, lineage pointers (`prevHash`, `lineageHash`), and tenant-scoping
 * foreign identifiers (`organizationId` or `userId`) used by the authenticated
 * monitor feed (`GET /transparency/logs/:logId/entries`). Historical leaves
 * remain immutable after object purge because leaves carry only IDs, counters,
 * and cryptographic hashes (never cleartext).
 *
 * Columns:
 * - `logId`: Owning transparency log (`transparency_logs.log_id`).
 * - `leafIndex`: Dense zero-based position in the RFC 9162 Merkle tree.
 * - `leafKind`: Canonical `v1` leaf kind.
 * - `objectKey`: Canonical `v1` object key.
 * - `organizationId`: Owning organization id for org-scoped leaves; `null` for
 *   global user-scoped leaves.
 * - `userId`: Owning user id for global user-scoped leaves; `null` for
 *   org-scoped leaves.
 * - `leafHash`: 64-character lowercase hex RFC 6962 leaf digest
 *   (`SHA-256(0x00 || canonicalLeafFrameBytes)`).
 * - `prevHash`: Optional 64-character lowercase hex predecessor digest (`null`
 *   on initial leaves and always `null` on `root_identity_pop`; always non-null
 *   on `purge_proof`).
 * - `lineageHash`: 64-character lowercase hex digest that the next leaf for
 *   this `objectKey` must reference in `prevHash`.
 * - `canonicalLeafJson`: Exact canonical UTF-8 JSON leaf payload text.
 * - `isTerminal`: `true` iff `leafKind` is `root_identity_pop` or
 *   `purge_proof`.
 * - `sequencedAt`: Server timestamp when the sequencer assigned `leafIndex`.
 *
 * Indexes:
 * - `transparency_log_entries_object_idx` backs per-`objectKey` lineage reads
 *   in leaf-index order.
 * - `transparency_log_entries_leaf_hash_idx` resolves inclusion proof positions
 *   from `(logId, leafHash)`.
 * - `transparency_log_entries_org_idx` scopes monitor entry reads to authorized
 *   organizations.
 * - `transparency_log_entries_user_idx` scopes monitor entry reads to
 *   authorized users.
 */
export const transparencyLogEntries = pgTable(
  "transparency_log_entries",
  {
    logId: text("log_id")
      .notNull()
      .references(() => transparencyLogs.logId, { onDelete: "restrict" }),
    leafIndex: bigint("leaf_index", { mode: "number" }).notNull(),
    leafKind: text("leaf_kind").$type<TransparencyLeafKind>().notNull(),
    objectKey: text("object_key").notNull(),
    organizationId: uuid("organization_id"),
    userId: uuid("user_id"),
    leafHash: text("leaf_hash").notNull(),
    prevHash: text("prev_hash"),
    lineageHash: text("lineage_hash").notNull(),
    canonicalLeafJson: text("canonical_leaf_json").notNull(),
    isTerminal: boolean("is_terminal").notNull().default(false),
    sequencedAt: timestamp("sequenced_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.logId, table.leafIndex],
      name: "transparency_log_entries_pkey",
    }),
    index("transparency_log_entries_object_idx").on(
      table.logId,
      table.objectKey,
      table.leafIndex,
    ),
    index("transparency_log_entries_leaf_hash_idx").on(
      table.logId,
      table.leafHash,
      table.leafIndex,
    ),
    index("transparency_log_entries_org_idx")
      .on(table.logId, table.organizationId, table.leafIndex)
      .where(sql`${table.organizationId} IS NOT NULL`),
    index("transparency_log_entries_user_idx")
      .on(table.logId, table.userId, table.leafIndex)
      .where(sql`${table.userId} IS NOT NULL`),
    check(
      "transparency_log_entries_leaf_index_range",
      sql`${table.leafIndex} >= 0 AND ${table.leafIndex} <= 9007199254740991`,
    ),
    check(
      "transparency_log_entries_kind_check",
      sql`${table.leafKind} IN ('root_identity_pop', 'user_device_state_head', 'principal_policy_head', 'access_manifest_head', 'document_content_key_bundle', 'attachment_binding_event', 'purge_proof', 'document_content_head')`,
    ),
    check(
      "transparency_log_entries_object_key_non_empty",
      sql`char_length(${table.objectKey}) >= 1`,
    ),
    check(
      "transparency_log_entries_leaf_hash_hex",
      sql`${table.leafHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "transparency_log_entries_prev_hash_hex",
      sql`${table.prevHash} IS NULL OR ${table.prevHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "transparency_log_entries_lineage_hash_hex",
      sql`${table.lineageHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "transparency_log_entries_json_non_empty",
      sql`char_length(${table.canonicalLeafJson}) >= 2`,
    ),
    check(
      "transparency_log_entries_terminal_check",
      sql`${table.isTerminal} = (${table.leafKind} IN ('root_identity_pop', 'purge_proof'))`,
    ),
    check(
      "transparency_log_entries_prev_hash_kind_check",
      sql`(${table.leafKind} <> 'root_identity_pop' OR ${table.prevHash} IS NULL) AND (${table.leafKind} <> 'purge_proof' OR ${table.prevHash} IS NOT NULL)`,
    ),
    check(
      "transparency_log_entries_scope_check",
      sql`(${table.leafKind} IN ('root_identity_pop', 'user_device_state_head') AND ${table.userId} IS NOT NULL AND ${table.organizationId} IS NULL) OR (${table.leafKind} NOT IN ('root_identity_pop', 'user_device_state_head') AND ${table.organizationId} IS NOT NULL AND ${table.userId} IS NULL)`,
    ),
  ],
);
