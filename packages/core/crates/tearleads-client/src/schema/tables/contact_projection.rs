//! Canonical SQLite host-projection table for contacts.

use super::super::{TableCategory, TableDefinition, TableKind};

/// App-owned SQLite projection of contact documents for fast Contacts listing.
///
/// `contactClientProjection` upserts one row per contact document on save and
/// deletes it when the document is removed. `loadProjectedContacts` joins it
/// with `documents` to compute write access for each listed contact.
///
/// Indexes:
/// - `containerId` serves container-scoped contact listing in
///   `loadProjectedContacts`.
///
/// Columns:
/// - `local_id`: Local document id matching `documents.local_id`.
/// - `document_id`: Server document id once synced, or `null` while local-only.
/// - `container_id`: Container holding the contact document, or `null` when
///   unplaced.
/// - `first_name` / `last_name` / `nickname` / `birthday`: Projected contact name
///   and birthday fields from the document's structured fields; empty string
///   when unset.
/// - `user_id`: Tearleads user id for a linked contact, or `null` for an
///   external contact.
/// - `encapsulation_public_key`: Contact's ML-KEM encapsulation public key when
///   recorded on the contact document, or `null`.
/// - `is_self`: `1` when the contact represents the signed-in user's own self
///   contact, `0` otherwise.
/// - `updated_at`: ISO-8601 timestamp of the document save that last updated the
///   projected row.
const CONTACT_PROJECTION: TableDefinition = TableDefinition {
    name: "contact_projection",
    kind: TableKind::Table,
    category: TableCategory::HostProjection,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "contact_projection" (
  "local_id" TEXT NOT NULL PRIMARY KEY,
  "document_id" TEXT,
  "container_id" TEXT,
  "first_name" TEXT NOT NULL DEFAULT '',
  "last_name" TEXT NOT NULL DEFAULT '',
  "nickname" TEXT NOT NULL DEFAULT '',
  "birthday" TEXT NOT NULL DEFAULT '',
  "user_id" TEXT,
  "encapsulation_public_key" TEXT,
  "is_self" INTEGER NOT NULL DEFAULT 0,
  "updated_at" TEXT NOT NULL
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "contact_projection_container_idx" ON "contact_projection" ("container_id")"#,
    ],
    required_columns: &["birthday"],
};

pub(super) const TABLES: &[TableDefinition] = &[CONTACT_PROJECTION];
