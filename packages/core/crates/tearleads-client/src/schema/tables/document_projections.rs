//! Canonical SQLite tables for projected document metadata, placements, and searchable text.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Local many-to-many projection between documents and containers.
///
/// The document summary row stores one selected `containerId` for primary list
/// placement, while this table keeps the full set of linked containers returned
/// by container/document sync. Removing a container deletes its links and may
/// repair affected document summary rows to point at another remaining link.
///
/// Indexes:
/// - `(documentId, containerId)` is the primary key and prevents duplicate
///   links for the same document/container pair.
/// - `(containerId, documentId)` serves the container-filtered link scans
///   (folder item and sidebar windows) as a covering index search.
///
/// Columns:
/// - `document_id`: Server document id whose container links are projected.
/// - `container_id`: Linked container id.
/// - `updated_at`: Local timestamp for the last replacement of the link set.
const DOCUMENT_CONTAINER_PROJECTION: TableDefinition = TableDefinition {
    name: "document_container_projection",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_container_projection" (
  "document_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "updated_at" TEXT NOT NULL,
  PRIMARY KEY ("document_id", "container_id")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "document_container_projection_container_idx" ON "document_container_projection" ("container_id", "document_id")"#,
    ],
    required_columns: &[],
};

/// Queryable document summary and detail projection.
///
/// The durable Loro state lives in `documents`. This table stores the fields the
/// app needs for document lists, summaries, and fast detail hydration without
/// opening the full Loro snapshot on every read.
///
/// The projected full text lives in `documentProjectionText`, keyed by the same
/// `localId`. Keeping it out of this row keeps list/window scans narrow: the
/// sidebar and summary queries read titles and placement from rows whose size
/// does not grow with document content.
///
/// Indexes:
/// - `localId` is the primary key for document projection lookups.
/// - `(containerId, updatedAt, localId) where containerId is not null` serves
///   container-scoped window/count scans without walking the whole table.
/// - `(organizationId) where containerId is null` serves the orphan-recovery
///   existence and window scans.
/// - `(documentId) where documentId is not null` serves the linked-placement
///   join from `documentContainerProjection` and server-id lookups.
///
/// Columns:
/// - `local_id`: Stable local document id. This joins to `documents.localId` for
///   rows where `documents.appKind = documents`.
/// - `document_id`: Server document id when known.
/// - `container_id`: Selected container for primary document placement, or
///   `null` if the document is not currently linked to a visible container.
/// - `organization_id`: Last-known owning organization. Stamped from the
///   container row when the document is detached because its container was
///   removed locally (e.g. access to a shared org was revoked and the container
///   tombstoned), so pending writes keep their org attribution after the
///   `containers` join source disappears. Read as a fallback only — a live
///   container join always wins.
/// - `document_kind`: Stored document kind. Defaults to `note`.
/// - `icon`: Optional custom icon id (`<pack>:<name>`) projected from
///   document metadata.
/// - `title`: Plain projected title. Defaults to the note fallback title.
/// - `updated_at`: Timestamp used for document list ordering.
const DOCUMENT_PROJECTION: TableDefinition = TableDefinition {
    name: "document_projection",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_projection" (
  "local_id" TEXT PRIMARY KEY,
  "document_id" TEXT,
  "container_id" TEXT,
  "organization_id" TEXT,
  "document_kind" TEXT NOT NULL DEFAULT 'note',
  "icon" TEXT,
  "title" TEXT NOT NULL DEFAULT 'Untitled note',
  "updated_at" TEXT NOT NULL
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "document_projection_container_updated_idx" ON "document_projection" ("container_id", "updated_at", "local_id") WHERE "container_id" IS NOT NULL"#,
        r#"CREATE INDEX IF NOT EXISTS "document_projection_orphan_organization_idx" ON "document_projection" ("organization_id") WHERE "container_id" IS NULL"#,
        r#"CREATE INDEX IF NOT EXISTS "document_projection_document_idx" ON "document_projection" ("document_id") WHERE "document_id" IS NOT NULL"#,
    ],
    required_columns: &["icon"],
};

/// Projected document text, split from `documentProjection` so content size
/// never bloats the rows that list/window queries scan. Loaded only by detail
/// reads (`loadDocument`) and the save-timestamp change check.
///
/// Columns:
/// - `local_id`: Stable local document id, matching `documentProjection.localId`.
/// - `text`: Plain projected text used to rebuild summaries/details.
/// - `attachment_names`: JSON object with one entry per attachment the document
///   content records, keyed `<contentSha256>:<slotId>`, whose value holds the
///   file `name` and its lower-cased `search` form. Null until the names are
///   first projected; a backfill fills null rows.
const DOCUMENT_PROJECTION_TEXT: TableDefinition = TableDefinition {
    name: "document_projection_text",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_projection_text" (
  "local_id" TEXT PRIMARY KEY,
  "text" TEXT NOT NULL,
  "attachment_names" TEXT
)"#,
    indexes: &[
        // Only documents awaiting their first filename projection need backfill.
        r#"CREATE INDEX IF NOT EXISTS "document_projection_text_missing_names_idx" ON "document_projection_text" ("local_id") WHERE "attachment_names" IS NULL"#,
    ],
    required_columns: &["attachment_names"],
};

/// The attachment slot a document shows as its avatar, resolved by the
/// document projector (`resolve_avatar_slot_id`) each time the document is
/// projected. A document without an avatar has no row. List queries join it,
/// then `document_attachment_blob_projection`, to show avatars without
/// opening documents. Kept apart from `document_projection` so documents
/// without a photo gallery carry nothing.
///
/// Columns:
/// - `local_id`: Local document id, matching `documentProjection.localId`.
/// - `slot_id`: The avatar's attachment slot: the chosen gallery photo's
///   current square crop, else the photo.
const DOCUMENT_AVATAR_PROJECTION: TableDefinition = TableDefinition {
    name: "document_avatar_projection",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_avatar_projection" (
  "local_id" TEXT PRIMARY KEY,
  "slot_id" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    DOCUMENT_CONTAINER_PROJECTION,
    DOCUMENT_PROJECTION,
    DOCUMENT_PROJECTION_TEXT,
    DOCUMENT_AVATAR_PROJECTION,
];
