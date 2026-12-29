import { sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

const TRANSPARENCY_LEAF_KIND_SQL_LIST =
  "'root_identity_pop', 'user_device_state_head', 'principal_policy_head', 'access_manifest_head', 'document_content_key_bundle', 'attachment_binding_event', 'purge_proof', 'document_content_head'";

const TRANSPARENCY_USER_LEAF_KIND_SQL_LIST =
  "'root_identity_pop', 'user_device_state_head'";

/** Shared SQL check predicate constraining a column to the 8 `v1` leaf kinds. */
export function transparencyLeafKindCheckSql(column: PgColumn) {
  return sql`${column} IN (${sql.raw(TRANSPARENCY_LEAF_KIND_SQL_LIST)})`;
}

/** Shared SQL check predicate enforcing user-vs-organization leaf scoping. */
export function transparencyLeafScopeCheckSql(
  leafKind: PgColumn,
  userId: PgColumn,
  organizationId: PgColumn,
) {
  return sql`(${leafKind} IN (${sql.raw(TRANSPARENCY_USER_LEAF_KIND_SQL_LIST)}) AND ${userId} IS NOT NULL AND ${organizationId} IS NULL) OR (${leafKind} NOT IN (${sql.raw(TRANSPARENCY_USER_LEAF_KIND_SQL_LIST)}) AND ${organizationId} IS NOT NULL AND ${userId} IS NULL)`;
}

/** Lifecycle state of one transparency log (`draft`, `active`, `frozen`, `retired`, `aborted`). */
export type TransparencyLogStatus =
  "draft" | "active" | "frozen" | "retired" | "aborted";

/** The closed set of canonical `v1` transparency leaf kinds. */
export type TransparencyLeafKind =
  | "root_identity_pop"
  | "user_device_state_head"
  | "principal_policy_head"
  | "access_manifest_head"
  | "document_content_key_bundle"
  | "attachment_binding_event"
  | "purge_proof"
  | "document_content_head";

/** Supported witness cosignature algorithm tags on stored `v1` checkpoints. */
export type TransparencyWitnessCosignatureAlgorithm =
  "ed25519-cosignature-v1" | "tearleads-ml-dsa-87";

/** One witness cosignature stored inside a persisted `v1` checkpoint. */
export interface TransparencyStoredWitnessCosignature {
  readonly witnessId: string;
  readonly algorithm: TransparencyWitnessCosignatureAlgorithm;
  readonly timestampUnixSeconds: number;
  readonly signature: string;
}

/** Structured `v1` checkpoint JSON stored on `transparency_logs`. */
export interface TransparencyStoredCheckpoint {
  readonly version: 1;
  readonly logId: string;
  readonly treeSize: number;
  readonly logRoot: string;
  readonly mapRoot: string | null;
  readonly issuedAt: string;
  readonly logKeyFingerprint: string;
  readonly signature: string;
  readonly c2spNoteSignature: string | null;
  readonly witnessCosignatures: readonly TransparencyStoredWitnessCosignature[];
}

/** Predecessor log checkpoint committed on shard cutover, rotation, or DR. */
export interface TransparencySourceCheckpoint {
  readonly sourceLogId: string;
  readonly sourceTreeSize: number;
  readonly sourceLogRoot: string;
  readonly breakGlassDr: boolean;
}

/** Closed per-`objectKey` lineage tip mirroring `tearleads-core::transparency::ObjectLineageTip`. */
export type TransparencyObjectTipState =
  | {
      readonly kind: "counter";
      readonly leafKind:
        | "access_manifest_head"
        | "document_content_key_bundle"
        | "document_content_head";
      readonly commitmentHash: string;
      readonly counter: number;
    }
  | {
      readonly kind: "keyed_counter";
      readonly leafKind: "user_device_state_head" | "principal_policy_head";
      readonly commitmentHash: string;
      readonly counter: number;
      readonly keyEpoch: number;
      readonly keyFingerprint: string;
      readonly seenKeyFingerprints: readonly string[];
    }
  | {
      readonly kind: "slot";
      readonly commitmentHash: string;
      readonly state:
        | {
            readonly status: "bound";
            readonly bindingId: string;
            readonly blobId: string;
          }
        | {
            readonly status: "detached";
            readonly detachedBindingId: string;
          };
      readonly seenBindingIds: readonly string[];
    }
  | {
      readonly kind: "terminal";
      readonly leafKind: "root_identity_pop" | "purge_proof";
      readonly commitmentHash: string;
    };

/**
 * Per-`logId` transparency log metadata, sequencer frontier, genesis/cutover
 * commitments, and latest log-signed and witness-cosigned checkpoints (`#3771`).
 *
 * The batch sequencer acquires a short-lived `FOR NO KEY UPDATE` row lock on
 * this table to drain `transparency_log_pending_leaves`, write dense entries
 * and RFC 6962 tiles, advance `sequencedTreeSize` and `sequencedLogRoot`, and
 * then releases the lock before performing ML-DSA-87 and C2SP note signing
 * (`FOR NO KEY UPDATE` avoids blocking `FOR KEY SHARE` foreign-key locks taken
 * by concurrent pending-leaf inserts). Signed and witnessed checkpoints advance
 * monotonically outside the sequencer lock; any crash between sequencing and
 * signing leaves `sequencedTreeSize > signedTreeSize` for automatic recovery.
 *
 * Columns:
 * - `logId`: Canonical schema-less C2SP origin identifier (for example
 *   `transparency.tearleads.com/v1/prod`). Primary key.
 * - `status`: Lifecycle state (`draft` for unactivated shard cutover drafts
 *   ignored by active sweeps, `active`, `frozen` during shard cutover,
 *   `retired` after cutover/rotation, or `aborted` for canceled shard drafts).
 * - `logKeyFingerprint`: 64-character lowercase hex SHA-256 fingerprint of the
 *   log's authoritative ML-DSA-87 public key.
 * - `c2spLogVkey`: Optional C2SP `0x01` Ed25519 verifying key string for
 *   external C2SP witness interoperability (`null` on PQ-only Option B shards).
 * - `sequencedTreeSize`: Total leaves committed in `transparency_log_entries`
 *   and `transparency_log_tiles` (`0..=2^53 - 1`).
 * - `sequencedLogRoot`: 64-character lowercase hex RFC 6962 root hash covering
 *   the first `sequencedTreeSize` leaves.
 * - `signedTreeSize`: Highest tree size covered by `signedCheckpoint`
 *   (`<= sequencedTreeSize`).
 * - `signedCheckpoint`: Latest ML-DSA-87-signed `v1` checkpoint JSON; `null`
 *   only before the log's first checkpoint is signed at size 0.
 * - `witnessedTreeSize`: Highest tree size covered by `witnessedCheckpoint`
 *   (`<= signedTreeSize`).
 * - `witnessedCheckpoint`: Latest quorum-verified witness-cosigned `v1`
 *   checkpoint JSON (updated on growth and refreshed in place on quiet-log
 *   re-cosigning); `null` before first witness quorum.
 * - `witnessedAt`: Server timestamp when `witnessedCheckpoint` was last
 *   refreshed with valid witness cosignatures.
 * - `genesisTreeSize`: Size of the imported genesis snapshot (`0` for a
 *   greenfield log).
 * - `genesisLogRoot`: 64-character lowercase hex RFC 6962 root hash at
 *   `genesisTreeSize`.
 * - `sourceCheckpoint`: Optional predecessor log checkpoint committed on
 *   planned rotation, org shard cutover, or break-glass DR (`null` on
 *   greenfield logs).
 * - `createdAt` / `updatedAt`: Server-side lifecycle timestamps.
 *
 * Indexes:
 * - `transparency_logs_status_idx` lets the witness cron and crash-recovery
 *   sweep scan active logs cleanly.
 */
export const transparencyLogs = pgTable(
  "transparency_logs",
  {
    logId: text("log_id").primaryKey(),
    status: text("status").$type<TransparencyLogStatus>().notNull(),
    logKeyFingerprint: text("log_key_fingerprint").notNull(),
    c2spLogVkey: text("c2sp_log_vkey"),
    sequencedTreeSize: bigint("sequenced_tree_size", { mode: "number" })
      .notNull()
      .default(0),
    sequencedLogRoot: text("sequenced_log_root").notNull(),
    signedTreeSize: bigint("signed_tree_size", { mode: "number" })
      .notNull()
      .default(0),
    signedCheckpoint:
      jsonb("signed_checkpoint").$type<TransparencyStoredCheckpoint>(),
    witnessedTreeSize: bigint("witnessed_tree_size", { mode: "number" })
      .notNull()
      .default(0),
    witnessedCheckpoint: jsonb(
      "witnessed_checkpoint",
    ).$type<TransparencyStoredCheckpoint>(),
    witnessedAt: timestamp("witnessed_at"),
    genesisTreeSize: bigint("genesis_tree_size", { mode: "number" })
      .notNull()
      .default(0),
    genesisLogRoot: text("genesis_log_root").notNull(),
    sourceCheckpoint:
      jsonb("source_checkpoint").$type<TransparencySourceCheckpoint>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("transparency_logs_status_idx").on(table.status, table.logId),
    check(
      "transparency_logs_id_non_empty",
      sql`char_length(${table.logId}) >= 1`,
    ),
    check(
      "transparency_logs_status_check",
      sql`${table.status} IN ('draft', 'active', 'frozen', 'retired', 'aborted')`,
    ),
    check(
      "transparency_logs_key_fp_hex",
      sql`${table.logKeyFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "transparency_logs_c2sp_vkey_check",
      sql`${table.c2spLogVkey} IS NULL OR char_length(${table.c2spLogVkey}) >= 1`,
    ),
    check(
      "transparency_logs_sequenced_size_range",
      sql`${table.sequencedTreeSize} >= 0 AND ${table.sequencedTreeSize} <= 9007199254740991`,
    ),
    check(
      "transparency_logs_sequenced_root_hex",
      sql`${table.sequencedLogRoot} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "transparency_logs_signed_size_order",
      sql`${table.signedTreeSize} >= 0 AND ${table.signedTreeSize} <= ${table.sequencedTreeSize}`,
    ),
    check(
      "transparency_logs_witnessed_size_order",
      sql`${table.witnessedTreeSize} >= 0 AND ${table.witnessedTreeSize} <= ${table.signedTreeSize}`,
    ),
    check(
      "transparency_logs_genesis_size_range",
      sql`${table.genesisTreeSize} >= 0 AND ${table.genesisTreeSize} <= 9007199254740991 AND (${table.status} IN ('draft', 'aborted') OR ${table.genesisTreeSize} <= ${table.sequencedTreeSize})`,
    ),
    check(
      "transparency_logs_genesis_root_hex",
      sql`${table.genesisLogRoot} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "transparency_logs_signed_checkpoint_check",
      sql`(${table.signedCheckpoint} IS NOT NULL OR ${table.signedTreeSize} = 0) AND (${table.signedCheckpoint} IS NULL OR COALESCE(jsonb_typeof(${table.signedCheckpoint}) = 'object' AND (${table.signedCheckpoint}->>'logId') = ${table.logId} AND jsonb_typeof(${table.signedCheckpoint}->'treeSize') = 'number' AND (${table.signedCheckpoint}->>'treeSize') = ${table.signedTreeSize}::text, false))`,
    ),
    check(
      "transparency_logs_witnessed_checkpoint_check",
      sql`(${table.witnessedCheckpoint} IS NOT NULL OR ${table.witnessedTreeSize} = 0) AND ((${table.witnessedCheckpoint} IS NULL) = (${table.witnessedAt} IS NULL)) AND (${table.witnessedCheckpoint} IS NULL OR COALESCE(jsonb_typeof(${table.witnessedCheckpoint}) = 'object' AND ${table.signedCheckpoint} IS NOT NULL AND (${table.witnessedCheckpoint}->>'logId') = ${table.logId} AND jsonb_typeof(${table.witnessedCheckpoint}->'treeSize') = 'number' AND (${table.witnessedCheckpoint}->>'treeSize') = ${table.witnessedTreeSize}::text, false))`,
    ),
    check(
      "transparency_logs_source_checkpoint_check",
      sql`(${table.genesisTreeSize} = 0 OR ${table.sourceCheckpoint} IS NOT NULL) AND (${table.sourceCheckpoint} IS NULL OR COALESCE(jsonb_typeof(${table.sourceCheckpoint}) = 'object' AND char_length(${table.sourceCheckpoint}->>'sourceLogId') >= 1 AND jsonb_typeof(${table.sourceCheckpoint}->'sourceTreeSize') = 'number' AND (${table.sourceCheckpoint}->>'sourceTreeSize') ~ '^[0-9]+$' AND (${table.sourceCheckpoint}->>'sourceLogRoot') ~ '^[0-9a-f]{64}$' AND jsonb_typeof(${table.sourceCheckpoint}->'breakGlassDr') = 'boolean', false))`,
    ),
  ],
);

/**
 * Latest committed lineage tip per `(logId, objectKey)` (`#3771`).
 *
 * Allows the short-lived batch sequencer transaction to enforce per-object
 * `prevHash` chaining, monotonic versions/epochs, historical key reuse refusal,
 * attachment-slot `blobId`/`bindingId` continuity, and document-purge
 * termination without scanning historical log entries.
 *
 * Columns:
 * - `logId`: Transparency log owning this tip (`transparency_logs.log_id`).
 * - `objectKey`: Canonical `v1` object key (for example
 *   `manifest:document:<org>:<doc>`).
 * - `latestLeafIndex`: Dense leaf index of the latest committed entry for this
 *   `objectKey`.
 * - `latestLeafKind`: Canonical `v1` leaf kind of that entry.
 * - `latestLineageHash`: 64-character lowercase hex digest that any direct
 *   successor leaf's `prevHash` must match.
 * - `isTerminal`: `true` iff `latestLeafKind` is immutable or terminal
 *   (`root_identity_pop` or `purge_proof`), blocking any further appends to
 *   this key (and, for document purges, sibling `dek:`, `attachment-slot:*`,
 *   and `content:` keys).
 * - `tipState`: Structured `TransparencyObjectTipState` snapshot matching
 *   `tearleads-core::transparency::ObjectLineageTip`.
 * - `updatedAt`: Server timestamp when the tip last advanced.
 */
export const transparencyLogObjectTips = pgTable(
  "transparency_log_object_tips",
  {
    logId: text("log_id")
      .notNull()
      .references(() => transparencyLogs.logId, { onDelete: "restrict" }),
    objectKey: text("object_key").notNull(),
    latestLeafIndex: bigint("latest_leaf_index", { mode: "number" }).notNull(),
    latestLeafKind: text("latest_leaf_kind")
      .$type<TransparencyLeafKind>()
      .notNull(),
    latestLineageHash: text("latest_lineage_hash").notNull(),
    isTerminal: boolean("is_terminal").notNull().default(false),
    tipState: jsonb("tip_state").$type<TransparencyObjectTipState>().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.logId, table.objectKey],
      name: "transparency_log_object_tips_pkey",
    }),
    check(
      "transparency_log_object_tips_key_non_empty",
      sql`char_length(${table.objectKey}) >= 1`,
    ),
    check(
      "transparency_log_object_tips_leaf_index_range",
      sql`${table.latestLeafIndex} >= 0 AND ${table.latestLeafIndex} <= 9007199254740991`,
    ),
    check(
      "transparency_log_object_tips_kind_check",
      transparencyLeafKindCheckSql(table.latestLeafKind),
    ),
    check(
      "transparency_log_object_tips_lineage_hash_hex",
      sql`${table.latestLineageHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "transparency_log_object_tips_state_object",
      sql`COALESCE(jsonb_typeof(${table.tipState}) = 'object' AND (${table.tipState}->>'commitmentHash') = ${table.latestLineageHash} AND (((${table.tipState}->>'kind') = 'counter' AND (${table.tipState}->>'leafKind') = ${table.latestLeafKind} AND ${table.latestLeafKind} IN ('access_manifest_head', 'document_content_key_bundle', 'document_content_head') AND NOT ${table.isTerminal}) OR ((${table.tipState}->>'kind') = 'keyed_counter' AND (${table.tipState}->>'leafKind') = ${table.latestLeafKind} AND ${table.latestLeafKind} IN ('user_device_state_head', 'principal_policy_head') AND NOT ${table.isTerminal}) OR ((${table.tipState}->>'kind') = 'slot' AND jsonb_typeof(${table.tipState}->'leafKind') IS NULL AND ${table.latestLeafKind} = 'attachment_binding_event' AND NOT ${table.isTerminal}) OR ((${table.tipState}->>'kind') = 'terminal' AND (${table.tipState}->>'leafKind') = ${table.latestLeafKind} AND ${table.latestLeafKind} IN ('root_identity_pop', 'purge_proof') AND ${table.isTerminal})), false)`,
    ),
  ],
);

/**
 * Compact RFC 6962 / C2SP `tlog-tiles` Merkle subtree storage (tile height 8,
 * width `1..=256`, levels `0..=7`) (`#3771`).
 *
 * Stores strictly opaque 32-byte RFC 6962 subtree hashes (concatenated as
 * lowercase hex) with zero tenant, organization, user, or object metadata so
 * public tile reads and C2SP witnesses never see application metadata. Each
 * row holds the complete subtree hashes at tree height `tileLevel * 8` starting
 * at subtree index `tileIndex * 256`; previously committed prefixes never
 * change when `tileWidth` grows toward 256, so any historical partial tile
 * width `W <= tileWidth` is the exact `W * 64`-hex-character prefix.
 *
 * Columns:
 * - `logId`: Owning transparency log (`transparency_logs.log_id`).
 * - `tileLevel`: Tile level `0..=7` (tree height `tileLevel * 8`; 8 levels
 *   cover `2^64` leaves).
 * - `tileIndex`: Zero-based tile index within `tileLevel`.
 * - `tileWidth`: Number of complete 32-byte subtree hashes stored (`1..=256`).
 * - `hashesHex`: Concatenation of `tileWidth` 64-character lowercase hex
 *   RFC 6962 subtree digests (`char_length = tileWidth * 64`).
 * - `updatedAt`: Server timestamp when this tile last grew.
 */
export const transparencyLogTiles = pgTable(
  "transparency_log_tiles",
  {
    logId: text("log_id")
      .notNull()
      .references(() => transparencyLogs.logId, { onDelete: "restrict" }),
    tileLevel: integer("tile_level").notNull(),
    tileIndex: bigint("tile_index", { mode: "number" }).notNull(),
    tileWidth: integer("tile_width").notNull(),
    hashesHex: text("hashes_hex").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.logId, table.tileLevel, table.tileIndex],
      name: "transparency_log_tiles_pkey",
    }),
    check(
      "transparency_log_tiles_level_range",
      sql`${table.tileLevel} >= 0 AND ${table.tileLevel} <= 7`,
    ),
    check(
      "transparency_log_tiles_index_range",
      sql`${table.tileIndex} >= 0 AND ${table.tileIndex} <= 9007199254740991`,
    ),
    check(
      "transparency_log_tiles_width_range",
      sql`${table.tileWidth} >= 1 AND ${table.tileWidth} <= 256`,
    ),
    check(
      "transparency_log_tiles_hashes_hex_check",
      sql`char_length(${table.hashesHex}) = ${table.tileWidth} * 64 AND ${table.hashesHex} ~ '^[0-9a-f]+$'`,
    ),
  ],
);
