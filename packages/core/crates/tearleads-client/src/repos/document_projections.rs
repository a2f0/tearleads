//! Projected document summaries, plain text, and container links
//! (`document_projection`, `document_projection_text`, and
//! `document_container_projection`).

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_text, run_in_savepoint};

/// Summary projection row in `document_projection`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentProjectionRecord {
    /// Stable local document id.
    pub local_id: String,
    /// Server document id when known.
    pub document_id: Option<String>,
    /// Primary container id (`None` when orphaned/unlinked).
    pub container_id: Option<String>,
    /// Fallback owning organization id when orphaned.
    pub organization_id: Option<String>,
    /// Document kind (`note`, `contact`, `calendar`, etc.).
    pub document_kind: String,
    /// Optional custom icon slug (`<pack>:<name>`).
    pub icon: Option<String>,
    /// Projected display title.
    pub title: String,
    /// ISO-8601 timestamp used for list ordering.
    pub updated_at: String,
}

/// Atomically replaces a document's projected container links in
/// `document_container_projection`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn replace_document_container_links<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    container_ids: &[&str],
    updated_at: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "replace_doc_links", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
            vec![SqlValue::Text(document_id.to_owned())],
        )?;
        if !container_ids.is_empty() {
            let batch: Vec<Vec<SqlValue>> = container_ids
                .iter()
                .map(|cid| {
                    vec![
                        SqlValue::Text(document_id.to_owned()),
                        SqlValue::Text((*cid).to_owned()),
                        SqlValue::Text(updated_at.to_owned()),
                    ]
                })
                .collect();
            let _ = tx.exec_many(
                r#"INSERT OR IGNORE INTO "document_container_projection"
                     (document_id, container_id, updated_at)
                   VALUES (?1, ?2, ?3)"#,
                &batch,
            )?;
        }
        Ok(())
    })
}

/// Upserts `document_projection` and `document_projection_text` atomically.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn upsert_document_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    summary: &DocumentProjectionRecord,
    plain_text: &str,
    attachment_names_json: Option<&str>,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "upsert_doc_projection", |tx| {
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_projection"
                 (local_id, document_id, container_id, organization_id, document_kind, icon, title, updated_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
               ON CONFLICT (local_id) DO UPDATE SET
                 document_id = excluded.document_id,
                 container_id = excluded.container_id,
                 organization_id = excluded.organization_id,
                 document_kind = excluded.document_kind,
                 icon = excluded.icon,
                 title = excluded.title,
                 updated_at = excluded.updated_at"#,
            vec![
                SqlValue::Text(summary.local_id.clone()),
                opt_text_bind(summary.document_id.as_deref()),
                opt_text_bind(summary.container_id.as_deref()),
                opt_text_bind(summary.organization_id.as_deref()),
                SqlValue::Text(summary.document_kind.clone()),
                opt_text_bind(summary.icon.as_deref()),
                SqlValue::Text(summary.title.clone()),
                SqlValue::Text(summary.updated_at.clone()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_projection_text" (local_id, text, attachment_names)
               VALUES (?1, ?2, ?3)
               ON CONFLICT (local_id) DO UPDATE SET
                 text = excluded.text,
                 attachment_names = excluded.attachment_names"#,
            vec![
                SqlValue::Text(summary.local_id.clone()),
                SqlValue::Text(plain_text.to_owned()),
                opt_text_bind(attachment_names_json),
            ],
        )?;
        Ok(())
    })
}

/// Lists `document_projection` summaries in a container ordered newest-first
/// using `document_projection_container_updated_idx`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_document_projections_in_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Vec<DocumentProjectionRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, document_id, container_id, organization_id,
                  document_kind, icon, title, updated_at
           FROM "document_projection"
           WHERE container_id = ?1
           ORDER BY updated_at DESC, local_id ASC"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok(DocumentProjectionRecord {
                local_id: req_text(row, "document_projection", "local_id")?,
                document_id: opt_text(row, "document_projection", "document_id")?,
                container_id: opt_text(row, "document_projection", "container_id")?,
                organization_id: opt_text(row, "document_projection", "organization_id")?,
                document_kind: req_text(row, "document_projection", "document_kind")?,
                icon: opt_text(row, "document_projection", "icon")?,
                title: req_text(row, "document_projection", "title")?,
                updated_at: req_text(row, "document_projection", "updated_at")?,
            })
        })
        .collect()
}
