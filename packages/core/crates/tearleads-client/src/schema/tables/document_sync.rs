//! Canonical SQLite tables for document sync verdicts, progress, peer preemptions, and orphan blob reclaims.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Durable byte-reclamation queue populated before orphan attachment rows go.
///
/// Columns:
/// - `storage_key`: Local blob storage key whose bytes may be deleted. The
///   reclaimer deletes the bytes unless a pending or projected attachment row
///   still names the key, then removes the row; a failed delete leaves it for
///   a later pass.
const DOCUMENT_ORPHAN_BLOB_RECLAIMS: TableDefinition = TableDefinition {
    name: "document_orphan_blob_reclaims",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_orphan_blob_reclaims" (
  "storage_key" TEXT NOT NULL PRIMARY KEY
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Served updates this device voided because they reused ids of operations it
/// holds under its own peer id with other operations: their writer committed
/// operations as this device, and a reader that judged that update before
/// this device's own voids this device's. A notice outlives its void row and
/// is reported once, when written.
///
/// Columns:
/// - `app_kind` / `local_id` / `document_id`: Document scope and server document.
/// - `update_id`: The update that reused this device's operation ids.
/// - `peer_id`: This device's peer id it reused.
/// - `writer_user_id` / `author_fingerprint`: Who signed that update, when the
///   served write header said.
/// - `noticed_at`: When this device first voided it.
const DOCUMENT_PEER_PREEMPTIONS: TableDefinition = TableDefinition {
    name: "document_peer_preemptions",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_peer_preemptions" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "update_id" TEXT NOT NULL,
  "peer_id" TEXT NOT NULL,
  "writer_user_id" TEXT,
  "author_fingerprint" TEXT,
  "noticed_at" TEXT NOT NULL,
  PRIMARY KEY ("app_kind", "local_id", "update_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Where a document's last completed pull reached, what it was judged with,
/// and what the pull in progress started from. One row per document scope.
///
/// Columns:
/// - `app_kind` / `local_id`: Document scope matching `documents`.
/// - `document_id`: The server document the pull read; a row for another id
///   is never sent.
/// - `through_update_id`: The completed pull's upper bound, or null before one
///   completes. Every update committed at or before it was either served and
///   processed (imported or voided) or had a declared span the request's
///   version already covered.
/// - `through_update_count`: How many updates the document held through
///   `throughUpdateId`, as the server counted them, or null when unknown. A
///   container listing's metadata update count at or below it owes no read.
/// - `through_version`: The persisted content frontier (`snapshotEndVersion`)
///   when the cursor was written. The cursor is sent only while the current
///   frontier covers it, so a restore to older state pulls by version alone.
/// - `judge`: The void rules and Loro decoder the verdicts were reached with
///   (`documentVerdictJudge`). A device whose judge changed sends no cursor
///   until a pull without one has judged every uncovered update again.
/// - `pull_judge` / `pull_sent_cursor`: The judge and the cursor of the first page
///   of the pull in progress (`pullJudge` is null when none is). A pull
///   advances the cursor only if every later page ran under the same two.
/// - `reconcile_lost_ops`: `1` while this device owes a raw-frontier check to
///   relay any restore-lost own-peer operations (set atomically when a pull
///   observes a missing cursor or rewound update count; cleared once verified).
/// - `own_peer_ids`: Canonical sorted comma-separated Loro `PeerID`s this device
///   has authored under for this document, retained across tail compaction and
///   seed/salt rotations so lost-ops reconciliation never drops prior local peers.
/// - `attribution_baseline_version`: Optional pre-v36 committed Loro version
///   vector captured when migrating an existing synced database to v36 so later
///   updates cannot falsely steal credit for pre-ledger counters and pre-v36
///   committed own-peer edits are not misclassified as `local_uncommitted`.
///   Cleared once a complete verified rebuild replaces the ledger from genesis.
const DOCUMENT_SYNC_PROGRESS: TableDefinition = TableDefinition {
    name: "document_sync_progress",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_sync_progress" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "through_update_id" TEXT,
  "through_update_count" INTEGER,
  "through_version" TEXT,
  "judge" TEXT,
  "pull_judge" TEXT,
  "pull_sent_cursor" TEXT,
  "reconcile_lost_ops" INTEGER NOT NULL DEFAULT 0,
  "own_peer_ids" TEXT NOT NULL DEFAULT '',
  "attribution_baseline_version" TEXT,
  PRIMARY KEY ("app_kind", "local_id")
)"#,
    indexes: &[],
    required_columns: &[
        "through_update_count",
        "reconcile_lost_ops",
        "own_peer_ids",
        "attribution_baseline_version",
    ],
};

/// Served updates this device will never apply: their payload is not the
/// update their signed metadata declares, or they cannot join the history
/// built from every earlier served update. Each is reported once, when its
/// row is first written; none sets the document's sync failure.
///
/// Columns:
/// - `app_kind` / `local_id` / `document_id`: Document scope and server document.
/// - `update_id`: The voided update.
/// - `stage` / `message`: Where judging failed and why, for diagnostics. A
///   `loro_runtime` row is a void only once `attempts` reaches
///   `MAX_LORO_RUNTIME_ATTEMPTS`; until then the update is unsettled and
///   judged again.
/// - `attempts`: For a `loro_runtime` row, how many process lifetimes have
///   each failed the Loro runtime on the update; null at other stages.
/// - `judge`: As in `document_sync_progress`. A verdict needs no content key
///   beside it: the update's signed envelope commits to the one key every
///   reader judges it under.
/// - `voided_at`: When this device first voided it.
const DOCUMENT_VOID_UPDATES: TableDefinition = TableDefinition {
    name: "document_void_updates",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_void_updates" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "update_id" TEXT NOT NULL,
  "stage" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "attempts" INTEGER,
  "judge" TEXT NOT NULL,
  "voided_at" TEXT NOT NULL,
  PRIMARY KEY ("app_kind", "local_id", "update_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Earliest-accepted verified write-header attribution spans for a local
/// document (`(app_kind, local_id)`), persisted atomically during sync pull
/// and push-ack settlement. Provisional unsynced own-peer edits are recorded
/// with `authority_kind = 'local_uncommitted'` and upgraded in place once the
/// server acknowledges a signed upload covering those counters.
///
/// Columns:
/// - `app_kind` / `local_id`: Local document scope matching `documents`.
/// - `peer_id`: Canonical decimal Loro `PeerID` whose counters are attributed.
/// - `start_counter` / `end_counter`: Half-open Loro op counter interval
///   `[start_counter, end_counter)` credited to this span.
/// - `update_id`: Server update identifier of the earliest accepted signed
///   upload that carried the span (or local queued update id while uncommitted).
/// - `receive_order`: Monotonic per-document acceptance sequence (`>= 1` for
///   verified spans; `0` for provisional `local_uncommitted` spans).
/// - `writer_user_id` / `writer_device_id` / `writer_key_fingerprint`: Verified
///   uploader signer identity from the authenticated `WriteHeader`.
/// - `author_user_id` / `author_device_id` / `author_key_fingerprint`: Verified
///   cryptographic author identity from the embedded ML-DSA-87 `PeerClaim`
///   (empty when no `PeerClaim` verified on this peer).
/// - `authority_kind`: Attribution authority (`authored`, `relayed`, `direct`,
///   or `local_uncommitted`).
/// - `signed_at`: Writer-signed ISO-8601 timestamp from `WriteHeader.signedAt`.
/// - `server_created_at`: Server-recorded upload timestamp (unsigned until
///   witnessed transparency timestamps supersede it).
/// - `transparency_log_id` / `transparency_tree_size` /
///   `transparency_leaf_index`: Nullable #3771 Gate 3 transparency proof
///   coordinates reserved for witnessed log inclusion.
const DOCUMENT_VERIFIED_ATTRIBUTION: TableDefinition = TableDefinition {
    name: "document_verified_attribution",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_verified_attribution" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "peer_id" TEXT NOT NULL,
  "start_counter" INTEGER NOT NULL,
  "end_counter" INTEGER NOT NULL,
  "update_id" TEXT NOT NULL,
  "receive_order" INTEGER NOT NULL,
  "writer_user_id" TEXT NOT NULL,
  "writer_device_id" TEXT NOT NULL,
  "writer_key_fingerprint" TEXT NOT NULL,
  "author_user_id" TEXT NOT NULL DEFAULT '',
  "author_device_id" TEXT NOT NULL DEFAULT '',
  "author_key_fingerprint" TEXT NOT NULL DEFAULT '',
  "authority_kind" TEXT NOT NULL,
  "signed_at" TEXT NOT NULL,
  "server_created_at" TEXT NOT NULL,
  "transparency_log_id" TEXT,
  "transparency_tree_size" INTEGER,
  "transparency_leaf_index" INTEGER,
  PRIMARY KEY ("app_kind", "local_id", "peer_id", "start_counter")
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    DOCUMENT_ORPHAN_BLOB_RECLAIMS,
    DOCUMENT_PEER_PREEMPTIONS,
    DOCUMENT_SYNC_PROGRESS,
    DOCUMENT_VERIFIED_ATTRIBUTION,
    DOCUMENT_VOID_UPDATES,
];
