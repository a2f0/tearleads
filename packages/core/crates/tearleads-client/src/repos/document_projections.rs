//! Projected document summaries, plain text, and container links
//! (`document_projection`, `document_projection_text`, and
//! `document_container_projection`).

use crate::ports::{SqlQuery, SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_bool, req_text, run_in_savepoint};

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

/// Removes one projected `(document_id, container_id)` link from
/// `document_container_projection`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn unlink_document_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    container_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"DELETE FROM "document_container_projection"
           WHERE document_id = ?1 AND container_id = ?2"#,
        vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(container_id.to_owned()),
        ],
    )?;
    Ok(())
}

/// Lists container IDs linked to `document_id` in `document_container_projection`
/// in deterministic ascending order.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_document_container_links<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT container_id FROM "document_container_projection"
           WHERE document_id = ?1
           ORDER BY container_id ASC"#,
        vec![SqlValue::Text(document_id.to_owned())],
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "document_container_projection", "container_id"))
        .collect()
}

/// Upserts `document_projection` and `document_projection_text` atomically.
///
/// Most writes move only `updated_at`, which one of the summary row's three
/// indexes holds, so those leave the other two alone.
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
        let mut write = SqlQuery {
            sql: r#"UPDATE "document_projection" SET updated_at = ?8
               WHERE local_id = ?1
                 AND (document_id, container_id, organization_id, document_kind, icon, title)
                   IS (?2, ?3, ?4, ?5, ?6, ?7)"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(summary.local_id.clone()),
                opt_text_bind(summary.document_id.as_deref()),
                opt_text_bind(summary.container_id.as_deref()),
                opt_text_bind(summary.organization_id.as_deref()),
                SqlValue::Text(summary.document_kind.clone()),
                opt_text_bind(summary.icon.as_deref()),
                SqlValue::Text(summary.title.clone()),
                SqlValue::Text(summary.updated_at.clone()),
            ],
        };
        if tx.exec(&write)?.rows_affected == 0 {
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
                 updated_at = excluded.updated_at"#
                .clone_into(&mut write.sql);
            let _ = tx.exec(&write)?;
        }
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

/// Projected contact row in `contact_projection` (`contactClientProjection.ts`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContactProjectionRecord {
    /// Local document id.
    pub local_id: String,
    /// Optional server document id.
    pub document_id: Option<String>,
    /// Optional primary container id.
    pub container_id: Option<String>,
    /// Contact first name.
    pub first_name: String,
    /// Contact last name.
    pub last_name: String,
    /// Contact nickname.
    pub nickname: String,
    /// Birthday string (`YYYY-MM-DD` or empty).
    pub birthday: String,
    /// Optional linked Tearleads user id.
    pub user_id: Option<String>,
    /// Optional base64 ML-KEM encapsulation public key.
    pub encapsulation_public_key: Option<String>,
    /// Whether this contact represents the signed-in user.
    pub is_self: bool,
    /// ISO-8601 projection timestamp.
    pub updated_at: String,
}

/// Deletes a document's summary and text projection rows (`document_projection_text`
/// and `document_projection`) atomically inside one savepoint.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_document_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "delete_doc_projection", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_projection_text" WHERE local_id = ?1"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_avatar_projection" WHERE local_id = ?1"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_projection" WHERE local_id = ?1"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?;
        Ok(())
    })
}

/// Upserts a projected contact row in `contact_projection`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn upsert_contact_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    row: &ContactProjectionRecord,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "contact_projection" (
             local_id, document_id, container_id, first_name, last_name,
             nickname, birthday, user_id, encapsulation_public_key, is_self, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
           ON CONFLICT (local_id) DO UPDATE SET
             document_id = excluded.document_id,
             container_id = excluded.container_id,
             first_name = excluded.first_name,
             last_name = excluded.last_name,
             nickname = excluded.nickname,
             birthday = excluded.birthday,
             user_id = excluded.user_id,
             encapsulation_public_key = excluded.encapsulation_public_key,
             is_self = excluded.is_self,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(row.local_id.clone()),
            opt_text_bind(row.document_id.as_deref()),
            opt_text_bind(row.container_id.as_deref()),
            SqlValue::Text(row.first_name.clone()),
            SqlValue::Text(row.last_name.clone()),
            SqlValue::Text(row.nickname.clone()),
            SqlValue::Text(row.birthday.clone()),
            opt_text_bind(row.user_id.as_deref()),
            opt_text_bind(row.encapsulation_public_key.as_deref()),
            SqlValue::Integer(i64::from(row.is_self)),
            SqlValue::Text(row.updated_at.clone()),
        ],
    )?;
    Ok(())
}

/// Deletes a `contact_projection` row by `local_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_contact_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"DELETE FROM "contact_projection" WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    Ok(())
}

fn decode_contact_row(row: &crate::ports::SqlRow) -> Result<ContactProjectionRecord, RepoError> {
    Ok(ContactProjectionRecord {
        local_id: req_text(row, "contact_projection", "local_id")?,
        document_id: opt_text(row, "contact_projection", "document_id")?,
        container_id: opt_text(row, "contact_projection", "container_id")?,
        first_name: req_text(row, "contact_projection", "first_name")?,
        last_name: req_text(row, "contact_projection", "last_name")?,
        nickname: req_text(row, "contact_projection", "nickname")?,
        birthday: req_text(row, "contact_projection", "birthday")?,
        user_id: opt_text(row, "contact_projection", "user_id")?,
        encapsulation_public_key: opt_text(row, "contact_projection", "encapsulation_public_key")?,
        is_self: req_bool(row, "contact_projection", "is_self")?,
        updated_at: req_text(row, "contact_projection", "updated_at")?,
    })
}

/// Returns `(has_contact_projection, has_calendar_projection)` for `local_id`
/// using one indexed `EXISTS` lookup.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn has_secondary_document_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<(bool, bool), RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT
            EXISTS(SELECT 1 FROM "contact_projection" WHERE local_id = ?1) AS had_contact,
            (EXISTS(SELECT 1 FROM "document_calendar_items" WHERE local_id = ?1)
                OR EXISTS(SELECT 1 FROM "document_calendar_index" WHERE local_id = ?1 AND is_calendar_source = 1)) AS had_calendar"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok((false, false));
    };
    let had_contact = matches!(
        row.columns.get("had_contact"),
        Some(SqlValue::Integer(n)) if *n != 0
    );
    let had_calendar = matches!(
        row.columns.get("had_calendar"),
        Some(SqlValue::Integer(n)) if *n != 0
    );
    Ok((had_contact, had_calendar))
}

/// Reads a `contact_projection` row by `local_id`, if present.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_contact_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<Option<ContactProjectionRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, document_id, container_id, first_name, last_name,
                  nickname, birthday, user_id, encapsulation_public_key, is_self, updated_at
           FROM "contact_projection" WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    res.rows.first().map(decode_contact_row).transpose()
}

/// Lists `contact_projection` rows (optionally filtered by `container_id`),
/// bounded by `limit` and ordered by `first_name ASC, last_name ASC, local_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_contact_projections<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: Option<&str>,
    limit: usize,
) -> Result<Vec<ContactProjectionRecord>, RepoError> {
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let res = if let Some(cid) = container_id {
        exec_sql(
            storage,
            r#"SELECT local_id, document_id, container_id, first_name, last_name,
                      nickname, birthday, user_id, encapsulation_public_key, is_self, updated_at
               FROM "contact_projection"
               WHERE container_id = ?1
               ORDER BY first_name ASC, last_name ASC, local_id ASC
               LIMIT ?2"#,
            vec![SqlValue::Text(cid.to_owned()), SqlValue::Integer(limit_i64)],
        )?
    } else {
        exec_sql(
            storage,
            r#"SELECT local_id, document_id, container_id, first_name, last_name,
                      nickname, birthday, user_id, encapsulation_public_key, is_self, updated_at
               FROM "contact_projection"
               ORDER BY first_name ASC, last_name ASC, local_id ASC
               LIMIT ?1"#,
            vec![SqlValue::Integer(limit_i64)],
        )?
    };
    res.rows.iter().map(decode_contact_row).collect()
}

/// Updates the primary `container_id` on `document_projection` and
/// `contact_projection` for `local_id` after container link replacement.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn update_document_projection_container<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    container_id: Option<&str>,
    updated_at: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"UPDATE "document_projection"
           SET container_id = ?2, updated_at = ?3
           WHERE local_id = ?1"#,
        vec![
            SqlValue::Text(local_id.to_owned()),
            opt_text_bind(container_id),
            SqlValue::Text(updated_at.to_owned()),
        ],
    )?;
    let _ = exec_sql(
        storage,
        r#"UPDATE "contact_projection"
           SET container_id = ?2, updated_at = ?3
           WHERE local_id = ?1"#,
        vec![
            SqlValue::Text(local_id.to_owned()),
            opt_text_bind(container_id),
            SqlValue::Text(updated_at.to_owned()),
        ],
    )?;
    Ok(())
}

/// Decodes the `document_projection` columns of `row`, which may carry
/// columns of joined tables besides.
///
/// # Errors
/// Returns [`RepoError::CorruptRow`].
pub fn decode_document_projection_row(
    row: &crate::ports::SqlRow,
) -> Result<DocumentProjectionRecord, RepoError> {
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
}

/// Reads one `document_projection` summary row by `local_id`, if present.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_document_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<Option<DocumentProjectionRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT local_id, document_id, container_id, organization_id,
                  document_kind, icon, title, updated_at
           FROM "document_projection"
           WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    res.rows
        .first()
        .map(decode_document_projection_row)
        .transpose()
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
        .map(decode_document_projection_row)
        .collect()
}
