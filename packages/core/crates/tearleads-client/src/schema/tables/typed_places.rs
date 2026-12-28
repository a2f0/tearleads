//! Canonical SQLite tables of where unsent work was written, and of where folders are signed
//! and listed.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Place and readers of each folder, from its newest signed head that this device has verified.
/// Nothing signs a folder listing, so `containers.parent_id` can say something else.
///
/// Columns:
/// - `id`: The folder.
/// - `parent_id`: Its signed parent, or null for a root.
/// - `readers`: JSON array of those whom the head grants access, as `<subject type>:<subject id>`.
const CONTAINER_SIGNED_PLACES: TableDefinition = TableDefinition {
    name: "container_signed_places",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_signed_places" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "parent_id" TEXT,
  "readers" TEXT NOT NULL
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Where a listing shows a folder, while its newest verified head says otherwise.
///
/// Columns:
/// - `id`: The folder.
/// - `parent_id`: Its listed parent, or null for a root.
const CONTAINER_LISTED_PLACES: TableDefinition = TableDefinition {
    name: "container_listed_places",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_listed_places" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "parent_id" TEXT
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Where the device showed a note or folder when its first unsent work was written. Both paths
/// hold folder ids from the linked folder upwards, each followed by a slash. A path that ends
/// at a root has a second slash. Otherwise the last folder is one that the device has no row
/// for.
///
/// Columns:
/// - `app_kind` / `local_id`: The document, as in `documents`.
/// - `container_id`: A folder that holds it, or empty string for the author-only Recovery sentinel.
///   A folder's own name is held by the folder.
/// - `path`: The place that was shown. Empty for a folder that was added elsewhere since, and
///   a single slash if the work was written in Recovery, narrowed past every previously shown
///   folder, or shown elsewhere by a backup, so that it goes only to the user.
/// - `held_path`: The signed place for which the work waits, as somebody new could read it
///   there. Null while nothing waits.
const DOCUMENT_TYPED_PLACES: TableDefinition = TableDefinition {
    name: "document_typed_places",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_typed_places" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "container_id" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "held_path" TEXT,
  PRIMARY KEY ("app_kind", "local_id", "container_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    CONTAINER_LISTED_PLACES,
    CONTAINER_SIGNED_PLACES,
    DOCUMENT_TYPED_PLACES,
];
