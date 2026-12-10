//! External-content FTS5 hybrid search repositories (`document_search_*` and
//! `container_search_*`).
//!
//! Every write updates the backing content table and its paired external-content
//! `unicode61` word and `trigram` FTS5 virtual tables atomically inside one
//! `SAVEPOINT`, anchored by explicit `INTEGER PRIMARY KEY` rowids (`search_rowid`)
//! so SQLite `VACUUM` never desynchronizes FTS5 rowids.

use std::collections::BTreeSet;

use crate::persistence::search::parse_hybrid_search_query;
use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, req_i64, req_text, run_in_savepoint};

/// Searchable container type text indexed in `container_search_fts_word`.
pub const CONTAINER_SEARCH_TYPE_TEXT: &str = "folder folders";

/// Indexed searchable document content stored in `document_search_content`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSearchEntry {
    /// Local document id (`documents.local_id`).
    pub local_id: String,
    /// Normalized document title.
    pub title: String,
    /// Normalized secret-filtered structured field text.
    pub structured_text: String,
    /// Normalized attachment text.
    pub attachment_text: String,
    /// Normalized body text.
    pub body_text: String,
    /// Normalized searchable document type labels and aliases.
    pub type_text: String,
    /// Extraction format version (`DOCUMENT_SEARCH_INDEX_VERSION`).
    pub index_version: i64,
    /// Document `snapshot_end_version` when indexed.
    pub snapshot_end_version: String,
}

fn delete_document_fts_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    rowid: i64,
    title: &str,
    structured_text: &str,
    attachment_text: &str,
    body_text: &str,
    type_text: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "document_search_fts_word" ("document_search_fts_word", rowid, title, structured_text, attachment_text, body_text, type_text)
           VALUES ('delete', ?1, ?2, ?3, ?4, ?5, ?6)"#,
        vec![
            SqlValue::Integer(rowid),
            SqlValue::Text(title.to_owned()),
            SqlValue::Text(structured_text.to_owned()),
            SqlValue::Text(attachment_text.to_owned()),
            SqlValue::Text(body_text.to_owned()),
            SqlValue::Text(type_text.to_owned()),
        ],
    )?;
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "document_search_fts_trigram" ("document_search_fts_trigram", rowid, title, structured_text, attachment_text, body_text)
           VALUES ('delete', ?1, ?2, ?3, ?4, ?5)"#,
        vec![
            SqlValue::Integer(rowid),
            SqlValue::Text(title.to_owned()),
            SqlValue::Text(structured_text.to_owned()),
            SqlValue::Text(attachment_text.to_owned()),
            SqlValue::Text(body_text.to_owned()),
        ],
    )?;
    Ok(())
}

fn insert_document_fts_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    rowid: i64,
    entry: &DocumentSearchEntry,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "document_search_fts_word" (rowid, title, structured_text, attachment_text, body_text, type_text)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#,
        vec![
            SqlValue::Integer(rowid),
            SqlValue::Text(entry.title.clone()),
            SqlValue::Text(entry.structured_text.clone()),
            SqlValue::Text(entry.attachment_text.clone()),
            SqlValue::Text(entry.body_text.clone()),
            SqlValue::Text(entry.type_text.clone()),
        ],
    )?;
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "document_search_fts_trigram" (rowid, title, structured_text, attachment_text, body_text)
           VALUES (?1, ?2, ?3, ?4, ?5)"#,
        vec![
            SqlValue::Integer(rowid),
            SqlValue::Text(entry.title.clone()),
            SqlValue::Text(entry.structured_text.clone()),
            SqlValue::Text(entry.attachment_text.clone()),
            SqlValue::Text(entry.body_text.clone()),
        ],
    )?;
    Ok(())
}

fn delete_existing_document_fts_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
) -> Result<Option<i64>, RepoError> {
    let existing = exec_sql(
        tx,
        r#"SELECT search_rowid, title, structured_text, attachment_text, body_text, type_text
           FROM "document_search_content" WHERE local_id = ?1"#,
        vec![SqlValue::Text(local_id.to_owned())],
    )?;
    let Some(row) = existing.rows.first() else {
        return Ok(None);
    };
    let rowid = req_i64(row, "document_search_content", "search_rowid")?;
    let old_title = req_text(row, "document_search_content", "title")?;
    let old_struct = req_text(row, "document_search_content", "structured_text")?;
    let old_attach = req_text(row, "document_search_content", "attachment_text")?;
    let old_body = req_text(row, "document_search_content", "body_text")?;
    let old_type = req_text(row, "document_search_content", "type_text")?;
    delete_document_fts_row(
        tx,
        rowid,
        &old_title,
        &old_struct,
        &old_attach,
        &old_body,
        &old_type,
    )?;
    Ok(Some(rowid))
}

/// Atomically upserts one `document_search_content` row and keeps both
/// external-content FTS5 virtual tables (`word` and `trigram`) synchronized.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn upsert_document_search_entry<S: StoragePort + ?Sized>(
    storage: &mut S,
    entry: &DocumentSearchEntry,
) -> Result<i64, RepoError> {
    run_in_savepoint(storage, "upsert_doc_search", |tx| {
        let rowid = if let Some(rowid) = delete_existing_document_fts_row(tx, &entry.local_id)? {
            let _ = exec_sql(
                tx,
                r#"UPDATE "document_search_content"
                   SET title = ?2, structured_text = ?3, attachment_text = ?4,
                       body_text = ?5, type_text = ?6, index_version = ?7,
                       snapshot_end_version = ?8
                   WHERE search_rowid = ?1"#,
                vec![
                    SqlValue::Integer(rowid),
                    SqlValue::Text(entry.title.clone()),
                    SqlValue::Text(entry.structured_text.clone()),
                    SqlValue::Text(entry.attachment_text.clone()),
                    SqlValue::Text(entry.body_text.clone()),
                    SqlValue::Text(entry.type_text.clone()),
                    SqlValue::Integer(entry.index_version),
                    SqlValue::Text(entry.snapshot_end_version.clone()),
                ],
            )?;
            rowid
        } else {
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "document_search_content"
                     (local_id, title, structured_text, attachment_text, body_text, type_text, index_version, snapshot_end_version)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
                vec![
                    SqlValue::Text(entry.local_id.clone()),
                    SqlValue::Text(entry.title.clone()),
                    SqlValue::Text(entry.structured_text.clone()),
                    SqlValue::Text(entry.attachment_text.clone()),
                    SqlValue::Text(entry.body_text.clone()),
                    SqlValue::Text(entry.type_text.clone()),
                    SqlValue::Integer(entry.index_version),
                    SqlValue::Text(entry.snapshot_end_version.clone()),
                ],
            )?;
            let inserted = exec_sql(
                tx,
                r#"SELECT search_rowid FROM "document_search_content" WHERE local_id = ?1"#,
                vec![SqlValue::Text(entry.local_id.clone())],
            )?;
            let row = inserted.rows.first().ok_or_else(|| RepoError::CorruptRow {
                table: "document_search_content",
                column: "search_rowid",
                detail: "inserted row missing search_rowid".to_owned(),
            })?;
            req_i64(row, "document_search_content", "search_rowid")?
        };
        insert_document_fts_row(tx, rowid, entry)?;
        Ok(rowid)
    })
}

/// Atomically removes a document from `document_search_content` and both
/// external-content FTS5 virtual tables. Returns `true` if removed.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn delete_document_search_entry<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "delete_doc_search", |tx| {
        let Some(rowid) = delete_existing_document_fts_row(tx, local_id)? else {
            return Ok(false);
        };
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_search_content" WHERE search_rowid = ?1"#,
            vec![SqlValue::Integer(rowid)],
        )?;
        Ok(true)
    })
}

/// Runs a hybrid (`unicode61` word + `trigram` substring) FTS5 search over
/// `document_search_content` using [`parse_hybrid_search_query`].
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn search_documents_hybrid<S: StoragePort + ?Sized>(
    storage: &mut S,
    raw_query: &str,
    limit: usize,
) -> Result<Vec<String>, RepoError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let parsed = parse_hybrid_search_query(raw_query);
    if parsed.is_empty {
        return Ok(Vec::new());
    }
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut seen = BTreeSet::new();
    let mut results = Vec::new();

    if let Some(word_expr) = parsed.word_match_expr {
        let res = exec_sql(
            storage,
            r#"SELECT c.local_id
               FROM "document_search_fts_word" AS f
               JOIN "document_search_content" AS c ON c.search_rowid = f.rowid
               WHERE "document_search_fts_word" MATCH ?1
               ORDER BY bm25("document_search_fts_word", 10.0, 4.0, 3.0, 2.0, 1.0) ASC, c.local_id ASC
               LIMIT ?2"#,
            vec![SqlValue::Text(word_expr), SqlValue::Integer(limit_i64)],
        )?;
        for row in &res.rows {
            let local_id = req_text(row, "document_search_content", "local_id")?;
            if seen.insert(local_id.clone()) {
                results.push(local_id);
            }
        }
    }

    if results.len() < limit
        && let Some(trigram_expr) = parsed.trigram_match_expr
    {
        let res = exec_sql(
            storage,
            r#"SELECT c.local_id
               FROM "document_search_fts_trigram" AS f
               JOIN "document_search_content" AS c ON c.search_rowid = f.rowid
               WHERE "document_search_fts_trigram" MATCH ?1
               ORDER BY bm25("document_search_fts_trigram", 10.0, 4.0, 3.0, 2.0) ASC, c.local_id ASC
               LIMIT ?2"#,
            vec![SqlValue::Text(trigram_expr), SqlValue::Integer(limit_i64)],
        )?;
        for row in &res.rows {
            if results.len() >= limit {
                break;
            }
            let local_id = req_text(row, "document_search_content", "local_id")?;
            if seen.insert(local_id.clone()) {
                results.push(local_id);
            }
        }
    }

    Ok(results)
}

fn delete_container_fts_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    rowid: i64,
    name: &str,
    type_text: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "container_search_fts_word" ("container_search_fts_word", rowid, name, type_text)
           VALUES ('delete', ?1, ?2, ?3)"#,
        vec![
            SqlValue::Integer(rowid),
            SqlValue::Text(name.to_owned()),
            SqlValue::Text(type_text.to_owned()),
        ],
    )?;
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "container_search_fts_trigram" ("container_search_fts_trigram", rowid, name)
           VALUES ('delete', ?1, ?2)"#,
        vec![SqlValue::Integer(rowid), SqlValue::Text(name.to_owned())],
    )?;
    Ok(())
}

/// Atomically upserts one `container_search_content` row and keeps
/// `container_search_fts_word` and `container_search_fts_trigram` synchronized.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn upsert_container_search_entry<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    source_name: &str,
    normalized_name: &str,
) -> Result<i64, RepoError> {
    run_in_savepoint(storage, "upsert_ctr_search", |tx| {
        let existing = exec_sql(
            tx,
            r#"SELECT search_rowid, name, type_text FROM "container_search_content" WHERE container_id = ?1"#,
            vec![SqlValue::Text(container_id.to_owned())],
        )?;
        let rowid = if let Some(row) = existing.rows.first() {
            let rowid = req_i64(row, "container_search_content", "search_rowid")?;
            let old_name = req_text(row, "container_search_content", "name")?;
            let old_type = req_text(row, "container_search_content", "type_text")?;
            delete_container_fts_row(tx, rowid, &old_name, &old_type)?;
            let _ = exec_sql(
                tx,
                r#"UPDATE "container_search_content"
                   SET source_name = ?2, name = ?3, type_text = ?4
                   WHERE search_rowid = ?1"#,
                vec![
                    SqlValue::Integer(rowid),
                    SqlValue::Text(source_name.to_owned()),
                    SqlValue::Text(normalized_name.to_owned()),
                    SqlValue::Text(CONTAINER_SEARCH_TYPE_TEXT.to_owned()),
                ],
            )?;
            rowid
        } else {
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "container_search_content" (container_id, source_name, name, type_text)
                   VALUES (?1, ?2, ?3, ?4)"#,
                vec![
                    SqlValue::Text(container_id.to_owned()),
                    SqlValue::Text(source_name.to_owned()),
                    SqlValue::Text(normalized_name.to_owned()),
                    SqlValue::Text(CONTAINER_SEARCH_TYPE_TEXT.to_owned()),
                ],
            )?;
            let inserted = exec_sql(
                tx,
                r#"SELECT search_rowid FROM "container_search_content" WHERE container_id = ?1"#,
                vec![SqlValue::Text(container_id.to_owned())],
            )?;
            let row = inserted.rows.first().ok_or_else(|| RepoError::CorruptRow {
                table: "container_search_content",
                column: "search_rowid",
                detail: "inserted row missing search_rowid".to_owned(),
            })?;
            req_i64(row, "container_search_content", "search_rowid")?
        };
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "container_search_fts_word" (rowid, name, type_text) VALUES (?1, ?2, ?3)"#,
            vec![
                SqlValue::Integer(rowid),
                SqlValue::Text(normalized_name.to_owned()),
                SqlValue::Text(CONTAINER_SEARCH_TYPE_TEXT.to_owned()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "container_search_fts_trigram" (rowid, name) VALUES (?1, ?2)"#,
            vec![
                SqlValue::Integer(rowid),
                SqlValue::Text(normalized_name.to_owned()),
            ],
        )?;
        Ok(rowid)
    })
}

/// Atomically removes a container from `container_search_content` and both
/// external-content FTS5 virtual tables. Returns `true` if removed.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn delete_container_search_entry<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "delete_ctr_search", |tx| {
        let existing = exec_sql(
            tx,
            r#"SELECT search_rowid, name, type_text FROM "container_search_content" WHERE container_id = ?1"#,
            vec![SqlValue::Text(container_id.to_owned())],
        )?;
        let Some(row) = existing.rows.first() else {
            return Ok(false);
        };
        let rowid = req_i64(row, "container_search_content", "search_rowid")?;
        let old_name = req_text(row, "container_search_content", "name")?;
        let old_type = req_text(row, "container_search_content", "type_text")?;
        delete_container_fts_row(tx, rowid, &old_name, &old_type)?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "container_search_content" WHERE search_rowid = ?1"#,
            vec![SqlValue::Integer(rowid)],
        )?;
        Ok(true)
    })
}

/// Runs a hybrid (`unicode61` word + `trigram` substring) FTS5 search over
/// `container_search_content`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn search_containers_hybrid<S: StoragePort + ?Sized>(
    storage: &mut S,
    raw_query: &str,
    limit: usize,
) -> Result<Vec<String>, RepoError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let parsed = parse_hybrid_search_query(raw_query);
    if parsed.is_empty {
        return Ok(Vec::new());
    }
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut seen = BTreeSet::new();
    let mut results = Vec::new();

    for (table, bm25_expr, maybe_expr) in [
        (
            "container_search_fts_word",
            r#"bm25("container_search_fts_word", 10.0, 1.0)"#,
            parsed.word_match_expr,
        ),
        (
            "container_search_fts_trigram",
            r#"bm25("container_search_fts_trigram", 10.0)"#,
            parsed.trigram_match_expr,
        ),
    ] {
        if results.len() >= limit {
            break;
        }
        if let Some(expr) = maybe_expr {
            let res = exec_sql(
                storage,
                &format!(
                    r#"SELECT c.container_id
                       FROM "{table}" AS f
                       JOIN "container_search_content" AS c ON c.search_rowid = f.rowid
                       WHERE "{table}" MATCH ?1
                       ORDER BY {bm25_expr} ASC, c.container_id ASC
                       LIMIT ?2"#
                ),
                vec![SqlValue::Text(expr), SqlValue::Integer(limit_i64)],
            )?;
            for row in &res.rows {
                if results.len() >= limit {
                    break;
                }
                let id = req_text(row, "container_search_content", "container_id")?;
                if seen.insert(id.clone()) {
                    results.push(id);
                }
            }
        }
    }
    Ok(results)
}
