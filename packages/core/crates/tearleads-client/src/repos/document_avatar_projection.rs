//! The attachment slot each document shows as its avatar
//! (`document_avatar_projection`).

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql};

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
    let _ = match slot_id {
        Some(slot_id) => exec_sql(
            storage,
            r#"INSERT INTO "document_avatar_projection" (local_id, slot_id) VALUES (?1, ?2)
               ON CONFLICT (local_id) DO UPDATE SET slot_id = excluded.slot_id"#,
            vec![
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(slot_id.to_owned()),
            ],
        )?,
        None => exec_sql(
            storage,
            r#"DELETE FROM "document_avatar_projection" WHERE local_id = ?1"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?,
    };
    Ok(())
}
