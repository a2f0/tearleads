//! Canonical SQLite tables for Loro read/write windows and runtime fault isolation.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Updates a death left unattributed: a window of several updates, or one
/// read by a lifetime that had already failed. While a scope has suspects its
/// pulls ask for one update a page, so each is read alone and a later death
/// counts toward it. One row per document scope.
///
/// Columns:
/// - `app_kind` / `local_id` / `document_id`: Document scope and server document.
/// - `suspects`: The updates, as a JSON array. A page that commits removes
///   those it served, and a completed pull removes the rest.
const DOCUMENT_LORO_ISOLATION: TableDefinition = TableDefinition {
    name: "document_loro_isolation",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_loro_isolation" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "suspects" TEXT NOT NULL,
  PRIMARY KEY ("app_kind", "local_id")
)"#,
    indexes: &[],
    required_columns: &[],
};

/// A lifetime reading served updates with Loro. The row is committed once
/// the reader's history is built, before the page's first update is read,
/// and deleted when the page's save commits, so a row whose lifetime has
/// ended was left by a process that crashed or was killed mid-import, and the
/// next sync pass attributes or isolates its updates. One row per
/// document scope and lifetime: a second pass reading the scope at once
/// replaces it, and each pass deletes only the row it wrote.
///
/// Columns:
/// - `app_kind` / `local_id` / `document_id`: Document scope and server document.
/// - `lifetime_id`: The lifetime (`loroLifetime.ts`) that opened it.
/// - `window_id`: The window, of the lifetime's, that wrote the row.
/// - `update_ids`: The page's unsettled updates in server order, as a JSON
///   array: those it reads with Loro, not its known voids.
/// - `counts`: 1 when the window held one update and its lifetime had met no
///   Loro runtime failure, so a death inside it is an attempt toward that
///   update; 0 when a death isolates the window's updates instead.
/// - `judge`: The judge (`documentVerdictJudge`) the window read with. A
///   window left by another judge counts nothing.
/// - `opened_at`: When it was opened, for diagnostics.
/// - `kind`: What a death inside it is charged to (`LoroWindowKind`): `read`
///   counts toward the update it held alone; `history`, a history-verification
///   pass, never counts toward sync update voids.
const DOCUMENT_LORO_WINDOWS: TableDefinition = TableDefinition {
    name: "document_loro_windows",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_loro_windows" (
  "app_kind" TEXT NOT NULL,
  "local_id" TEXT NOT NULL,
  "lifetime_id" TEXT NOT NULL,
  "window_id" TEXT NOT NULL,
  "document_id" TEXT NOT NULL,
  "update_ids" TEXT NOT NULL,
  "counts" INTEGER NOT NULL,
  "judge" TEXT NOT NULL,
  "opened_at" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'read',
  PRIMARY KEY ("app_kind", "local_id", "lifetime_id")
)"#,
    indexes: &[],
    required_columns: &["kind"],
};

pub(super) const TABLES: &[TableDefinition] = &[DOCUMENT_LORO_ISOLATION, DOCUMENT_LORO_WINDOWS];
