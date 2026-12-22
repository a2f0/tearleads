//! The queue of attachment files on this device that may be deleted
//! (`document_orphan_blob_reclaims`), and the writes that share a transaction with it.
//!
//! A file enters the queue when the app stores it before any row names it, and when
//! sync deletes the note that it was downloaded for. A row that names the file takes
//! it out again. So a file that was attached once and then replaced, removed or given
//! up is not in the queue: the history of its note can restore it.

use crate::ports::{SqlValue, StoragePort};

use super::documents::{
    delete_document_local_records, is_storage_key_referenced_by_any_attachment,
};
use super::{RepoError, exec_sql, req_text, run_in_savepoint};

const QUEUE: &str = "document_orphan_blob_reclaims";

/// Queues orphan blob `storage_key`s in `document_orphan_blob_reclaims` (`INSERT OR IGNORE`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn queue_orphan_blob_reclaims<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_keys: &[String],
) -> Result<(), RepoError> {
    if storage_keys.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "queue_orphan_blobs", |tx| {
        for key in storage_keys {
            if key.is_empty() {
                continue;
            }
            let _ = exec_sql(
                tx,
                r#"INSERT OR IGNORE INTO "document_orphan_blob_reclaims" (storage_key) VALUES (?1)"#,
                vec![SqlValue::Text(key.clone())],
            )?;
        }
        Ok(())
    })
}

/// Lists up to `limit` queued `document_orphan_blob_reclaims` that follow `after`,
/// ordered by `storage_key ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_orphan_blob_reclaims<S: StoragePort + ?Sized>(
    storage: &mut S,
    after: Option<&str>,
    limit: usize,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT storage_key FROM "document_orphan_blob_reclaims"
           WHERE storage_key > ?1 ORDER BY storage_key ASC LIMIT ?2"#,
        vec![
            SqlValue::Text(after.unwrap_or_default().to_owned()),
            SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)),
        ],
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, QUEUE, "storage_key"))
        .collect()
}

/// Acknowledges (deletes) one reclaimed `storage_key` from `document_orphan_blob_reclaims`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn acknowledge_orphan_blob_reclaim<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_orphan_blob_reclaims" WHERE storage_key = ?1"#,
        vec![SqlValue::Text(storage_key.to_owned())],
    )?;
    Ok(res.rows_affected > 0)
}

/// Runs the statement that writes a row naming the file `storage_key`, and takes the
/// file out of the queue in the same transaction.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn write_row_naming_file<S: StoragePort + ?Sized>(
    storage: &mut S,
    storage_key: &str,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "write_row_naming_file", |tx| {
        let _ = acknowledge_orphan_blob_reclaim(tx, storage_key)?;
        let _ = exec_sql(tx, sql, bindings)?;
        Ok(())
    })
}

/// Deletes a document that sync takes off this device, like
/// [`delete_document_local_records`], and queues the files that were downloaded for it
/// and that no other row names. Returns `true` if a `documents` row existed.
///
/// A downloaded file is called `blob-<blob id>`, and only its row leads to it. A file
/// called `blob-local-<sha256>` stays: it was attached or recovered on this device, it
/// may never have been uploaded, and the history of any note with the same content
/// finds it by that name without a row.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn delete_synced_document_records<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "delete_synced_doc", |tx| {
        let downloaded = exec_sql(
            tx,
            r#"SELECT DISTINCT storage_key FROM "document_attachment_blob_projection"
               WHERE local_id = ?1 AND storage_key = 'blob-' || blob_id
                 AND storage_key NOT LIKE 'blob-local-%'"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?;
        let existed = delete_document_local_records(tx, app_kind, local_id)?;
        let mut unused = Vec::new();
        for row in &downloaded.rows {
            let key = req_text(row, "document_attachment_blob_projection", "storage_key")?;
            if !is_storage_key_referenced_by_any_attachment(tx, &key)? {
                unused.push(key);
            }
        }
        queue_orphan_blob_reclaims(tx, &unused)?;
        Ok(existed)
    })
}
