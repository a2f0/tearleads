//! Canonical SQLite tables for documents and their Loro update history and checkpoints.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Full-history persistence for local documents (checkpoint + tail) — the ONLY
/// durable content source. Record rows in `documents` carry runtime metadata
/// and the content frontier (`snapshotEndVersion`), never content. The
/// checkpoint holds a full-history snapshot refreshed only at compaction, and
/// the tail appends every update (local deltas and decrypted remote updates)
/// written since. Restore = import checkpoint + replay tail; compaction =
/// export full history from the live doc, replace the checkpoint, clear the
/// tail — all bounded and amortized. Container metadata stores its content (an
/// exported-updates blob) as its checkpoint row, with no tail.
///
/// Columns:
/// - `app_kind` / `local_id`: Document scope matching `documents`; one
///   checkpoint per scope.
/// - `snapshot`: Base64 Loro full-history snapshot; for container metadata,
///   the base64 updates export.
/// - `end_version_vector`: Base64-encoded Loro version vector the snapshot
///   covers. An unforced replacement of a document checkpoint must cover it
///   too.
/// - `revision`: Token replaced on every write. A document checkpoint
///   replacement applies only while the random UUID it read is still stored,
///   so a concurrent writer that replaced the row first wins. Container
///   metadata, replaced with its record, reuses `updatedAt`.
/// - `updated_at`: ISO-8601 time the checkpoint was last written. The orphan
///   sweep deletes document checkpoints older than its cutoff that have no
///   `documents` row.
const DOCUMENT_HISTORY_CHECKPOINTS: TableDefinition = TableDefinition {
    name: "document_history_checkpoints",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_history_checkpoints" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "snapshot" TEXT NOT NULL,
  "end_version_vector" TEXT NOT NULL,
  "revision" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("app_kind", "local_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// The local update log: one row per Loro update, serving as both the history
/// tail (restore = checkpoint + tail) and the outbound write queue.
///
/// Every locally authored update is stored once. While it waits for sync it
/// carries an `updateId` (the id submitted to the server) and the version-vector
/// metadata the submission needs; settlement clears them, leaving the row as
/// ordinary tail history until compaction folds it into a checkpoint. Before a
/// send, a contiguous run of queued local rows may be replaced by one merged
/// row holding exactly their operations: the first row is updated in place
/// (same `id`, `createdAt` and `rowid`, so the same queue and replay position)
/// under a fresh `updateId`, and the other rows are deleted.
///
/// Invariant: compaction never deletes a queued row, so a checkpoint can cover
/// a queued update's operations without removing it from the queue.
///
/// Columns:
/// - `id`: Row id; tail compaction deletes by it.
/// - `app_kind` / `local_id`: Document scope matching `documents`.
/// - `update_data`: Serialized Loro update payload.
/// - `origin`: "local" (authored on this device) or "remote" (decrypted
///   pulled update) for tail rows. Restores use it to advance the
///   outgoing-delta marker across remote rows — their ops are already
///   server-side — while a local row left behind by a crash stays below the
///   marker so the next edit re-derives and sends it. "outbox" marks a queued
///   update with no tail role (container metadata, whose content is its
///   checkpoint, and full-state re-uploads after a remote reset); restores and
///   compaction never see it and settlement deletes it.
/// - `created_at`: Insertion timestamp; with `rowid`, deterministic replay order.
/// - `update_id`: Present exactly while the row is queued for sync; rekeyed
///   after a lost acknowledgement poisons the submitted id, and replaced by a
///   fresh id when queued rows merge. An id never names two payloads.
/// - `partial_start_version_vector` / `partial_end_version_vector`: Version vectors
///   around a queued partial update.
/// - `rekey_count`: Durable bound on rekeys of a queued row; a merged row takes
///   the largest count among the rows it replaces.
/// - `push_attempted`: `1` once this queued row has been transmitted in a push
///   or initial-sync request, preventing local coalescing from replacing its
///   `update_id` after a lost HTTP acknowledgement. Cleared on settle or rekey.
const DOCUMENT_HISTORY_UPDATES: TableDefinition = TableDefinition {
    name: "document_history_updates",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_history_updates" (
  "id" TEXT PRIMARY KEY,
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "update_data" TEXT NOT NULL,
  "origin" TEXT NOT NULL,
  "created_at" TEXT NOT NULL,
  "update_id" TEXT,
  "partial_start_version_vector" TEXT,
  "partial_end_version_vector" TEXT,
  "rekey_count" INTEGER NOT NULL DEFAULT 0,
  "push_attempted" INTEGER NOT NULL DEFAULT 0
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "document_history_updates_scope_created_idx" ON "document_history_updates" ("app_kind", "local_id", "created_at")"#,
        r#"CREATE UNIQUE INDEX IF NOT EXISTS "document_history_updates_update_id_idx" ON "document_history_updates" ("update_id") WHERE "update_id" IS NOT NULL"#,
        // Queued rows only: pending counts and pending loads skip settled history.
        r#"CREATE INDEX IF NOT EXISTS "document_history_updates_queued_scope_idx" ON "document_history_updates" ("app_kind", "local_id", "created_at") WHERE "update_id" IS NOT NULL"#,
    ],
    required_columns: &["update_id", "push_attempted"],
};

/// Durable Loro-backed document records shared by app features.
///
/// This table stores encrypted document runtime state for multiple app domains.
/// `appKind` namespaces records for documents and container metadata. User-facing
/// list data is projected into feature-specific read models.
///
/// Indexes:
/// - `(appKind, localId)` is the primary key and scopes local document lookups.
/// - `(appKind, documentId) where documentId is not null` supports resolving a
///   server document id back to the local row during discovery and relinking.
/// - `(appKind, localId)` over records whose `pendingBaseVersion` differs from
///   a non-empty `snapshotEndVersion` serves the pending-write queue's
///   deferred-tail scan, which repeats that condition, so it reads only
///   unsettled records instead of every synced one.
/// - `(appKind, updatedAt, localId) where documentId is null and syncFailureCode is null and syncFailureMessage is null`
///   serves bounded new-document creation selection in `(updatedAt, localId)`
///   order without sorting.
///
/// Columns:
/// - `app_kind`: Local domain namespace for the row, such as `documents` or
///   `container-metadata`.
/// - `local_id`: Stable local id inside `appKind`. It may be created before a
///   server `documentId` exists.
/// - `document_id`: Server document id once the record is known remotely, or
///   `null` while the document is local-only.
/// - `access_epoch`: Epoch of the document's access manifest, from its last sync or
///   from a listing at that epoch or a later one. It is not the epoch of the
///   content key, which a key renewal raises alone. Defaults to the initial epoch.
/// - `access_state_hash`: Current document access/manifest state hash returned by
///   sync, when known.
/// - `effective_access_level`: This user's access to the document as the server
///   lists it: `read`, `write`, or `admin`. Defaults to `read`, and readers
///   treat an unknown value as `read`; only `write` and `admin` allow local
///   edits.
/// - `last_commit_lsn`: Last remote commit cursor applied to this local document.
/// - `document_manifest_bundle`: Serialized document manifest bundle used for
///   encrypted document sync.
/// - `content_key_bundle`: Serialized content-key material needed to open the
///   local document.
/// - `document_kek_targets`: Serialized KEK target state for document key wraps.
/// - `pending_base_version`: Encoded oplog version through which every persisted
///   op is already enqueued or synced. Persisted so a restart restores the
///   outgoing-delta marker instead of re-seeding it past a device-first
///   `deferRemoteSync` write's un-advanced op. `null` when unset.
/// - `pull_continuation`: Durable progress for the next bounded remote pull.
/// - `peer_salt`: Salt that moved this record's writer peer after the server
///   refused its old one as another user's (`recordPeerSeed`); `null` while
///   the record writes on its first derived peer.
/// - `committed_version`: Encoded version vector of what sync settlements
///   showed the server to hold of the record's history: per peer, the highest
///   counter of any update a pull served and this device accepted, or of any
///   outgoing update the server acknowledged. A settlement and a peer
///   recovery's install raise it, by merging; no save, queue change, relay,
///   rebase, or rotation lowers it. A remote reset and a discard clear it.
///   `null` until the first settlement. A peer refusal is judged against it
///   and against where the queue starts (`knownCommittedOf`).
/// - `recovery_generation`: Atomic raw-history recovery writer fence.
/// - `recovery_document_id`: Former server id for cross-client post-purge recreation.
/// - `create_target_container_ids`: Canonical JSON array of container ids this
///   device targeted in `POST /documents` while `document_id` was still `NULL`,
///   so a retried create after an own-device move still recognizes its own
///   signed birth manifest and replays the move. Cleared to `NULL` once
///   `document_id` is assigned or on remote reset.
/// - `snapshot_end_version`: Encoded end version vector of the persisted content
///   (which lives in the durable-history tables, never on this row), written on
///   every content persist. Lets the pending-write queue's deferred-tail scan
///   compare version coverage without loading content. Empty string when the
///   document has never hydrated content, which readers treat as "no deferred
///   tail claimable".
/// - `restored_from_backup`: `1` for documents restored from a `.tbu` local
///   backup. While `1`, a verified remote purge detaches the restored copy
///   read-only into Recovery (`remotely_purged`) instead of wiping it, and clears
///   it to `0`. On a new note, the answer to its creation clears it: if the server
///   knows the note already, it stays there where the server has it.
/// - `sync_failure_code`: Closed `SyncRefusalCode` of the recorded failure, or
///   null when it has none. `remotely_purged` marks a copy with unsynced edits
///   that a verified remote purge moved into Recovery; it is terminal: no
///   retry or later failure replaces or clears it until the local copy is
///   discarded.
/// - `sync_failure_message` / `sync_failure_attempted_at`: The last terminal sync
///   failure or quarantined incoming update for this scope.
///   The durable write queue (queued rows of `documentHistoryUpdates`) has no
///   status columns, so these let the write-queue view and footer explain why
///   the document is blocked. `syncFailureMessage` is non-null exactly when a
///   failure is recorded; a newer failure replaces the old, and a later fully
///   validated sync pass, a remote reset, or the scope's teardown clears
///   both.
/// - `attachment_repair_requested_at`: ISO-8601 time a container document
///   listing marked `hasMissingBlobBytes: true` for this document, persisted
///   in the same savepoint that advances the container lane watermark so a
///   restart or mid-crawl failure cannot lose the holder-side repair
///   obligation. Cleared once a repair pass settles terminally.
/// - `updated_at`: Local timestamp for the last persisted runtime-state update.
const DOCUMENTS: TableDefinition = TableDefinition {
    name: "documents",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "documents" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "document_id" TEXT,
  "access_epoch" INTEGER NOT NULL DEFAULT 1,
  "access_state_hash" TEXT,
  "effective_access_level" TEXT NOT NULL DEFAULT 'read',
  "last_commit_lsn" TEXT,
  "document_manifest_bundle" TEXT,
  "content_key_bundle" TEXT,
  "document_kek_targets" TEXT,
  "pending_base_version" TEXT,
  "pull_continuation" TEXT,
  "peer_salt" TEXT,
  "committed_version" TEXT,
  "recovery_generation" INTEGER NOT NULL DEFAULT 0,
  "recovery_document_id" TEXT,
  "create_target_container_ids" TEXT,
  "snapshot_end_version" TEXT NOT NULL DEFAULT '',
  "restored_from_backup" INTEGER NOT NULL DEFAULT 0,
  "sync_failure_code" TEXT,
  "sync_failure_message" TEXT,
  "sync_failure_attempted_at" TEXT,
  "attachment_repair_requested_at" TEXT,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("app_kind", "local_id")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "documents_app_document_idx" ON "documents" ("app_kind", "document_id") WHERE "document_id" IS NOT NULL"#,
        r#"CREATE INDEX IF NOT EXISTS "documents_deferred_tail_idx" ON "documents" ("app_kind", "local_id") WHERE "snapshot_end_version" <> '' AND "pending_base_version" IS NOT "snapshot_end_version""#,
        r#"CREATE INDEX IF NOT EXISTS "documents_local_create_order_idx" ON "documents" ("app_kind", "updated_at", "local_id") WHERE "document_id" IS NULL AND "sync_failure_code" IS NULL AND "sync_failure_message" IS NULL"#,
        r#"CREATE INDEX IF NOT EXISTS "documents_sync_failure_idx" ON "documents" ("app_kind", "local_id") WHERE "sync_failure_message" IS NOT NULL"#,
        r#"CREATE INDEX IF NOT EXISTS "documents_attachment_repair_idx" ON "documents" ("app_kind", "local_id") WHERE "attachment_repair_requested_at" IS NOT NULL"#,
    ],
    required_columns: &[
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
        "attachment_repair_requested_at",
    ],
};

pub(super) const TABLES: &[TableDefinition] = &[
    DOCUMENT_HISTORY_CHECKPOINTS,
    DOCUMENT_HISTORY_UPDATES,
    DOCUMENTS,
];
