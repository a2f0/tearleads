import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";
import { documentAttachmentSightingTables } from "./documentAttachmentSightingSchema";
import { documentListingRevalidationTables } from "./documentListingRevalidationSchema";
import { documentLoroWindowTables } from "./documentLoroWindowSchema";
import { documentSyncVerdictTables } from "./documentSyncVerdictSchema";

const accessLevelColumn = "effective_access_level";
/**
 * Durable Loro-backed document records shared by app features.
 *
 * This table stores encrypted document runtime state for multiple app domains.
 * `appKind` namespaces records for documents and container metadata. User-facing
 * list data is projected into feature-specific read models.
 *
 * Columns:
 * - `appKind`: Local domain namespace for the row, such as `documents` or
 *   `container-metadata`.
 * - `localId`: Stable local id inside `appKind`. It may be created before a
 *   server `documentId` exists.
 * - `documentId`: Server document id once the record is known remotely, or
 *   `null` while the document is local-only.
 * - `accessEpoch`: Latest access epoch persisted for the document. Defaults to
 *   the initial epoch.
 * - `accessStateHash`: Current document access/manifest state hash returned by
 *   sync, when known.
 * - `effectiveAccessLevel`: This user's access to the document as the server
 *   lists it: `read`, `write`, or `admin`. Defaults to `read`, and readers
 *   treat an unknown value as `read`; only `write` and `admin` allow local
 *   edits.
 * - `lastCommitLsn`: Last remote commit cursor applied to this local document.
 * - `documentManifestBundle`: Serialized document manifest bundle used for
 *   encrypted document sync.
 * - `contentKeyBundle`: Serialized content-key material needed to open the
 *   local document.
 * - `documentKekTargets`: Serialized KEK target state for document key wraps.
 * - `pendingBaseVersion`: Encoded oplog version through which every persisted
 *   op is already enqueued or synced. Persisted so a restart restores the
 *   outgoing-delta marker instead of re-seeding it past a device-first
 *   `deferRemoteSync` write's un-advanced op. `null` when unset.
 * - `snapshotEndVersion`: Encoded end version vector of the persisted content
 *   (which lives in the durable-history tables, never on this row), written on
 *   every content persist. Lets the pending-write queue's deferred-tail scan
 *   compare version coverage without loading content. Empty string when the
 *   document has never hydrated content, which readers treat as "no deferred
 *   tail claimable".
 * - `recoveryGeneration`: Atomic raw-history recovery writer fence.
 * - `recoveryDocumentId`: Former server id for cross-client post-purge recreation.
 * - `pullContinuation`: Durable progress for the next bounded remote pull.
 * - `peerSalt`: Salt that moved this record's writer peer after the server
 *   refused its old one as another user's (`recordPeerSeed`); `null` while
 *   the record writes on its first derived peer.
 * - `committedVersion`: Encoded version vector of what sync settlements
 *   showed the server to hold of the record's history: per peer, the highest
 *   counter of any update a pull served and this device accepted, or of any
 *   outgoing update the server acknowledged. A settlement and a peer
 *   recovery's install raise it, by merging; no save, queue change, relay,
 *   rebase, or rotation lowers it. A remote reset and a discard clear it.
 *   `null` until the first settlement. A peer refusal is judged against it
 *   and against where the queue starts (`knownCommittedOf`).
 * - `createTargetContainerIds`: JSON array of container ids targeted by prior
 *   `POST /documents` attempts while `documentId` is still `null`, preserving
 *   birth-manifest ownership across local moves before create retry.
 * - `restoredFromBackup`: `1` for remote-backed documents just restored from a
 *   `.tbu` local backup until the first verified live discovery or document
 *   sync confirms the document still exists on the server (clearing it to `0`).
 *   While `1`, a verified remote purge detaches the restored copy read-only
 *   into Recovery (`remotely_purged`) instead of wiping it.
 * - `syncFailureCode`: Closed `SyncRefusalCode` of the recorded failure, or
 *   null when it has none. `remotely_purged` marks a copy with unsynced edits
 *   that a verified remote purge moved into Recovery; it is terminal: no
 *   retry or later failure replaces or clears it until the local copy is
 *   discarded.
 * - `syncFailureMessage`, `syncFailureAttemptedAt`: The last terminal sync
 *   failure or quarantined incoming update for this scope.
 *   The durable write queue (queued rows of `documentHistoryUpdates`) has no
 *   status columns, so these let the write-queue view and footer explain why
 *   the document is blocked. `syncFailureMessage` is non-null exactly when a
 *   failure is recorded; a newer failure replaces the old, and a later fully
 *   validated sync pass, a remote reset, or the scope's teardown clears
 *   both.
 * - `updatedAt`: Local timestamp for the last persisted runtime-state update.
 *
 * Indexes:
 * - `(appKind, localId)` is the primary key and scopes local document lookups.
 * - `(appKind, documentId) where documentId is not null` supports resolving a
 *   server document id back to the local row during discovery and relinking.
 * - `(appKind, localId)` over records whose `pendingBaseVersion` differs from
 *   a non-empty `snapshotEndVersion` serves the pending-write queue's
 *   deferred-tail scan, which repeats that condition, so it reads only
 *   unsettled records instead of every synced one.
 */
export const documents = sqliteTable(
  "documents",
  {
    appKind: text("app_kind").notNull(),
    localId: text("local_id").notNull(),
    documentId: text("document_id"),
    accessEpoch: integer("access_epoch").notNull().default(1),
    accessStateHash: text("access_state_hash"),
    effectiveAccessLevel: text(accessLevelColumn).notNull().default("read"),
    lastCommitLsn: text("last_commit_lsn"),
    documentManifestBundle: text("document_manifest_bundle"),
    contentKeyBundle: text("content_key_bundle"),
    documentKekTargets: text("document_kek_targets"),
    pendingBaseVersion: text("pending_base_version"),
    pullContinuation: text("pull_continuation"),
    peerSalt: text("peer_salt"),
    committedVersion: text("committed_version"),
    recoveryGeneration: integer("recovery_generation").notNull().default(0),
    recoveryDocumentId: text("recovery_document_id"),
    createTargetContainerIds: text("create_target_container_ids"),
    snapshotEndVersion: text("snapshot_end_version").notNull().default(""),
    restoredFromBackup: integer("restored_from_backup").notNull().default(0),
    syncFailureCode: text("sync_failure_code"),
    syncFailureMessage: text("sync_failure_message"),
    syncFailureAttemptedAt: text("sync_failure_attempted_at"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.appKind, table.localId] }),
    index("documents_app_document_idx")
      .on(table.appKind, table.documentId)
      .where(sql`${table.documentId} IS NOT NULL`),
    index("documents_deferred_tail_idx")
      .on(table.appKind, table.localId)
      .where(
        sql`${table.snapshotEndVersion} <> '' AND ${table.pendingBaseVersion} IS NOT ${table.snapshotEndVersion}`,
      ),
    index("documents_sync_failure_idx")
      .on(table.appKind, table.localId)
      .where(sql`${table.syncFailureMessage} IS NOT NULL`),
  ],
);

/**
 * Full-history persistence for local documents (checkpoint + tail) — the ONLY
 * durable content source. Record rows in `documents` carry runtime metadata
 * and the content frontier (`snapshotEndVersion`), never content. The
 * checkpoint holds a full-history snapshot refreshed only at compaction, and
 * the tail appends every update (local deltas and decrypted remote updates)
 * written since. Restore = import checkpoint + replay tail; compaction =
 * export full history from the live doc, replace the checkpoint, clear the
 * tail — all bounded and amortized. Container metadata stores its content (an
 * exported-updates blob) as its checkpoint row, with no tail.
 *
 * Columns:
 * - `appKind`, `localId`: Document scope matching `documents`; one
 *   checkpoint per scope.
 * - `snapshot`: Base64 Loro full-history snapshot; for container metadata,
 *   the base64 updates export.
 * - `endVersionVector`: Base64-encoded Loro version vector the snapshot
 *   covers. An unforced replacement of a document checkpoint must cover it
 *   too.
 * - `revision`: Token replaced on every write. A document checkpoint
 *   replacement applies only while the random UUID it read is still stored,
 *   so a concurrent writer that replaced the row first wins. Container
 *   metadata, replaced with its record, reuses `updatedAt`.
 * - `updatedAt`: ISO-8601 time the checkpoint was last written. The orphan
 *   sweep deletes document checkpoints older than its cutoff that have no
 *   `documents` row.
 */
export const documentHistoryCheckpoints = sqliteTable(
  "document_history_checkpoints",
  {
    appKind: text("app_kind").notNull(),
    localId: text("local_id").notNull(),
    snapshot: text("snapshot").notNull(),
    endVersionVector: text("end_version_vector").notNull(),
    revision: text("revision").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.appKind, table.localId] })],
);

/**
 * The local update log: one row per Loro update, serving as both the history
 * tail (restore = checkpoint + tail) and the outbound write queue.
 *
 * Every locally authored update is stored once. While it waits for sync it
 * carries an `updateId` (the id submitted to the server) and the version-vector
 * metadata the submission needs; settlement clears them, leaving the row as
 * ordinary tail history until compaction folds it into a checkpoint. Before a
 * send, a contiguous run of queued local rows may be replaced by one merged
 * row holding exactly their operations: the first row is updated in place
 * (same `id`, `createdAt` and `rowid`, so the same queue and replay position)
 * under a fresh `updateId`, and the other rows are deleted.
 *
 * Columns:
 * - `id`: Row id; tail compaction deletes by it.
 * - `appKind`, `localId`: Document scope matching `documents`.
 * - `updateData`: Serialized Loro update payload.
 * - `origin`: "local" (authored on this device) or "remote" (decrypted
 *   pulled update) for tail rows. Restores use it to advance the
 *   outgoing-delta marker across remote rows — their ops are already
 *   server-side — while a local row left behind by a crash stays below the
 *   marker so the next edit re-derives and sends it. "outbox" marks a queued
 *   update with no tail role (container metadata, whose content is its
 *   checkpoint, and full-state re-uploads after a remote reset); restores and
 *   compaction never see it and settlement deletes it.
 * - `createdAt`: Insertion timestamp; with `rowid`, deterministic replay order.
 * - `updateId`: Present exactly while the row is queued for sync; rekeyed
 *   after a lost acknowledgement poisons the submitted id, and replaced by a
 *   fresh id when queued rows merge. An id never names two payloads.
 * - `partialStartVersionVector` / `partialEndVersionVector`: Version vectors
 *   around a queued partial update.
 * - `rekeyCount`: Durable bound on rekeys of a queued row; a merged row takes
 *   the largest count among the rows it replaces.
 *
 * Invariant: compaction never deletes a queued row, so a checkpoint can cover
 * a queued update's operations without removing it from the queue.
 */
export const documentHistoryUpdates = sqliteTable(
  "document_history_updates",
  {
    id: text("id"),
    appKind: text("app_kind").notNull(),
    localId: text("local_id").notNull(),
    updateData: text("update_data").notNull(),
    origin: text("origin").notNull(),
    createdAt: text("created_at").notNull(),
    updateId: text("update_id"),
    partialStartVersionVector: text("partial_start_version_vector"),
    partialEndVersionVector: text("partial_end_version_vector"),
    rekeyCount: integer("rekey_count").notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("document_history_updates_scope_created_idx").on(
      table.appKind,
      table.localId,
      table.createdAt,
    ),
    uniqueIndex("document_history_updates_update_id_idx")
      .on(table.updateId)
      .where(sql`${table.updateId} IS NOT NULL`),
    // Queued rows only: pending counts and pending loads skip settled history.
    index("document_history_updates_queued_scope_idx")
      .on(table.appKind, table.localId, table.createdAt)
      .where(sql`${table.updateId} IS NOT NULL`),
  ],
);

export const documentTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(documents),
    requiredColumns: [
      "pull_continuation",
      "peer_salt",
      "committed_version",
      "recovery_generation",
      "recovery_document_id",
      "create_target_container_ids",
      "restored_from_backup",
      "sync_failure_code",
      "sync_failure_message",
      "sync_failure_attempted_at",
    ],
  },
  defineSqlTableSchema(documentHistoryCheckpoints),
  {
    ...defineSqlTableSchema(documentHistoryUpdates),
    requiredColumns: ["update_id"],
  },
  ...documentSyncVerdictTables,
  ...documentLoroWindowTables,
  ...documentAttachmentSightingTables,
  ...documentListingRevalidationTables,
];
