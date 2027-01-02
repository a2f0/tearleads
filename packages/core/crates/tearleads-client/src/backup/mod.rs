//! Sans-I/O local `.tbu` v19 backup container framing, SQLite DDL schema
//! validation, and security-anchor restore merge logic that never goes back.

mod anchor_table;
/// Keeps the checkpoints of this device, and what a file says beyond them apart.
pub mod anchors;
mod anchors_org;
/// Monotonic restore merges for trusted identity pins, organization founders,
/// and principal grant retirements.
pub mod anchors_pins;
/// Monotonic restore merges and verification for terminal security anchors
/// (`document_purge_checkpoints` and `security_incidents`).
pub mod anchors_terminal;
/// Security-anchor restore merge for `transparency_log_pins`.
pub mod anchors_transparency;
/// Pure backup table classification (`SECURITY_ANCHOR_TABLE_NAMES`,
/// `DEVICE_LOCAL_TABLE_NAMES`, `KEPT_BY_A_RESTORE`, and `classify_backup_table`).
pub mod device_tables;
/// Fixed-width `.tbu` v19 file and chunk header codec, IV derivation, and AAD.
pub mod header;
/// SQLite DDL tokenizer and `CREATE TABLE` / `CREATE INDEX` validator.
pub mod schema;
/// Typed backup table/row model, timestamp validation, and index merge helpers.
pub mod table;

use thiserror::Error;

/// Structured evidence returned when a backup's `document_purge_checkpoints`
/// row conflicts with a locally verified purge checkpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPurgeConflict {
    /// Document identifier whose purge checkpoint disagrees.
    pub document_id: String,
    /// Owning organization identifier.
    pub organization_id: String,
    /// Live local document manifest hash.
    pub current_document_manifest_hash: String,
    /// Live local purge event hash.
    pub current_purge_event_hash: String,
    /// Restored backup document manifest hash.
    pub restored_document_manifest_hash: String,
    /// Restored backup purge event hash.
    pub restored_purge_event_hash: String,
}

/// Errors produced by backup framing, DDL validation, or security-anchor merges.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum BackupError {
    /// Validation or conflict refusal carrying the exact user-facing message.
    #[error("{0}")]
    Invalid(String),
    /// A `document_purge_checkpoints` row disagrees with the locally verified pin.
    #[error("Backup disagrees with the local document purge checkpoint")]
    PurgeConflict(Box<DocumentPurgeConflict>),
}

impl BackupError {
    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_anchor_table;
#[cfg(test)]
mod tests_anchors;
#[cfg(test)]
mod tests_org_identity_anchors;
#[cfg(test)]
mod tests_transparency_anchors;
