//! The attachment slot each document shows as its avatar
//! (`document_avatar_projection`).

use crate::ports::StoragePort;

use super::{RepoError, run_sql, text_binds, upsert};

/// Records the attachment slot a document shows as its avatar in
/// `document_avatar_projection`, or removes its row when it has none.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_document_avatar_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    slot_id: Option<&str>,
) -> Result<(), RepoError> {
    match slot_id {
        Some(slot_id) => upsert(
            storage,
            "document_avatar_projection",
            "local_id, slot_id",
            "local_id",
            text_binds(&[local_id, slot_id]),
        ),
        None => run_sql(
            storage,
            r#"DELETE FROM "document_avatar_projection" WHERE local_id = ?1"#,
            text_binds(&[local_id]),
        ),
    }
}
