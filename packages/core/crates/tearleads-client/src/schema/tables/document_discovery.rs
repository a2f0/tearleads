//! Canonical SQLite tables for listing revalidations and placement intent link targets.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Additional link targets of a document placement intent in `localIntents`,
/// keyed by that intent's current revision id and settled with it.
///
/// Columns:
/// - `intent_id`: `localIntents.id` of the intent's current revision. Each
///   enqueue rewrites the intent's targets under its new id.
/// - `operation`: `link` adds the document to the container (optimistic, not
///   yet accepted by the server); `unlink` removes a server-accepted link;
///   `keep` retains an already-server-accepted link during a
///   `replace_linked_containers` placement or after taking back an unlink, and
///   `undo` takes back a queued `link` that the server may have accepted.
/// - `container_id`: Container the document is linked to, unlinked from,
///   retained in, or taken back from, besides the intent's target container.
///
/// Enums:
/// - `operation`: `link`, `unlink`, `keep`, `undo`
const DOCUMENT_INTENT_LINK_TARGETS: TableDefinition = TableDefinition {
    name: "document_intent_link_targets",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_intent_link_targets" (
  "intent_id" TEXT NOT NULL,
  "operation" TEXT NOT NULL DEFAULT 'link',
  "container_id" TEXT NOT NULL,
  PRIMARY KEY ("intent_id", "container_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Records of ordinary documents that a container listing showed moved past
/// what the record last read, and that still owe a read. A document whose
/// lane covers it is not probed when its store opens or its socket
/// reconnects, so this row is what recovers an edit or an access change whose
/// hint was lost. It is written before the lane watermark advances past the
/// listed row, so a restart before the read still owes it.
///
/// A debt belongs to one record, not to the document: after an identity
/// recovery or a relink two records can name one server document, and each
/// keeps its own cursor and key bundle. A store reads and settles only its own
/// record's debt.
///
/// Columns:
/// - `local_id`: The record that owes the read.
/// - `document_id`: The server document the listing named; a record that now
///   names another document no longer owes it.
/// - `advertised_update_count`: The most updates a listing counted for it; a
///   read settles the request only once the record's processed cursor covers
///   them.
/// - `advertised_access_epoch`: The epoch of the newest access head a listing
///   showed. Each head of a document has its own epoch, and a head move
///   raises it, so a read settles the request only once the manifest the
///   record's last pull saved is at that epoch or a later one.
/// - `revision`: Replaced when the debt points to another document or raises
///   its advertised count or access epoch, and kept when a request repeats
///   an unchanged or lower debt for the same document, so an in-flight read
///   can still settle a repeated debt while newer debts stay protected.
/// - `requested_at`: When this device last recorded the request.
const DOCUMENT_LISTING_REVALIDATIONS: TableDefinition = TableDefinition {
    name: "document_listing_revalidations",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_listing_revalidations" (
  "local_id" TEXT NOT NULL PRIMARY KEY,
  "document_id" TEXT NOT NULL,
  "advertised_update_count" INTEGER NOT NULL,
  "advertised_access_epoch" INTEGER NOT NULL,
  "revision" TEXT NOT NULL,
  "requested_at" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &["local_id", "advertised_access_epoch"],
};

pub(super) const TABLES: &[TableDefinition] =
    &[DOCUMENT_INTENT_LINK_TARGETS, DOCUMENT_LISTING_REVALIDATIONS];
