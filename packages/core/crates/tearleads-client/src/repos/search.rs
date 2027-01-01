//! External-content FTS5 hybrid search repositories (`document_search_*` and
//! `container_search_*`).
//!
//! Every write updates the backing content table and its paired external-content
//! `unicode61` word and `trigram` FTS5 virtual tables atomically inside one
//! `SAVEPOINT`, anchored by explicit `INTEGER PRIMARY KEY` rowids (`search_rowid`)
//! so SQLite `VACUUM` never desynchronizes FTS5 rowids.

use crate::persistence::search::parse_hybrid_search_query;
use crate::ports::{SqlValue, StoragePort};
use tearleads_core::canonical::StringSet;

use super::{
    RepoError, exec_sql, opt_text_bind, req_i64, req_text, run_in_savepoint, run_sql, text_binds,
};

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

impl DocumentSearchEntry {
    /// What the FTS5 tables are built from: the extraction version and the text.
    fn indexed(&self) -> (i64, [&str; 5]) {
        let Self {
            local_id: _,
            title,
            structured_text,
            attachment_text,
            body_text,
            type_text,
            index_version,
            snapshot_end_version: _,
        } = self;
        (
            *index_version,
            [
                title,
                structured_text,
                attachment_text,
                body_text,
                type_text,
            ],
        )
    }
}

/// The command that has an external-content FTS5 table drop an entry. FTS5
/// tokenizes the text again to find it, so the text must be what was indexed.
const FTS_DELETE: &str = "delete";

/// Adds `entry` to both FTS5 tables, or, with [`FTS_DELETE`], drops it from
/// them. FTS5 reads a `NULL` command as a plain insert.
fn write_document_fts_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    command: Option<&str>,
    rowid: i64,
    entry: &DocumentSearchEntry,
) -> Result<(), RepoError> {
    let mut bindings = vec![
        opt_text_bind(command),
        SqlValue::Integer(rowid),
        SqlValue::Text(entry.title.clone()),
        SqlValue::Text(entry.structured_text.clone()),
        SqlValue::Text(entry.attachment_text.clone()),
        SqlValue::Text(entry.body_text.clone()),
    ];
    run_sql(
        storage,
        r#"INSERT INTO "document_search_fts_trigram" ("document_search_fts_trigram", rowid, title, structured_text, attachment_text, body_text)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#,
        bindings.clone(),
    )?;
    bindings.push(SqlValue::Text(entry.type_text.clone()));
    run_sql(
        storage,
        r#"INSERT INTO "document_search_fts_word" ("document_search_fts_word", rowid, title, structured_text, attachment_text, body_text, type_text)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"#,
        bindings,
    )
}

/// Reads the stored search row of `local_id` with its `search_rowid`.
fn read_document_search_entry<S: StoragePort + ?Sized>(
    tx: &mut S,
    local_id: &str,
) -> Result<Option<(i64, DocumentSearchEntry)>, RepoError> {
    const TABLE: &str = "document_search_content";
    let stored = exec_sql(
        tx,
        r#"SELECT search_rowid, title, structured_text, attachment_text, body_text, type_text,
                  index_version, snapshot_end_version
           FROM "document_search_content" WHERE local_id = ?1"#,
        text_binds(&[local_id]),
    )?;
    let Some(row) = stored.rows.first() else {
        return Ok(None);
    };
    let mut r = super::RowReader::new(row, TABLE);
    let rowid = r.req_i64("search_rowid");
    let entry = DocumentSearchEntry {
        local_id: local_id.to_owned(),
        title: r.req_text("title"),
        structured_text: r.req_text("structured_text"),
        attachment_text: r.req_text("attachment_text"),
        body_text: r.req_text("body_text"),
        type_text: r.req_text("type_text"),
        index_version: r.req_i64("index_version"),
        snapshot_end_version: r.req_text("snapshot_end_version"),
    };
    r.finish((rowid, entry)).map(Some)
}

/// Reads the `search_rowid` that SQLite gave the row just inserted for `id`.
fn read_inserted_rowid<S: StoragePort + ?Sized>(
    tx: &mut S,
    table: &'static str,
    sql: &str,
    id: &str,
) -> Result<i64, RepoError> {
    let inserted = exec_sql(tx, sql, text_binds(&[id]))?;
    let row = inserted.rows.first().ok_or_else(|| {
        RepoError::corrupt_row(
            table,
            "search_rowid",
            "inserted row missing search_rowid".to_owned(),
        )
    })?;
    req_i64(row, table, "search_rowid")
}

/// Atomically upserts one `document_search_content` row and keeps both
/// external-content FTS5 virtual tables (`word` and `trigram`) synchronized.
///
/// The FTS5 tables hold nothing but the text, so a row stored with the same
/// text under the same `index_version` keeps its entries there, and a row
/// stored exactly as `entry` is not written at all.
///
/// # Errors
/// Returns [`RepoError::Storage`], [`RepoError::Schema`], or [`RepoError::CorruptRow`].
pub fn upsert_document_search_entry<S: StoragePort + ?Sized>(
    storage: &mut S,
    entry: &DocumentSearchEntry,
) -> Result<i64, RepoError> {
    run_in_savepoint(storage, "upsert_doc_search", |tx| {
        let stored = read_document_search_entry(tx, &entry.local_id)?;
        let mut reindex = true;
        if let Some((rowid, old)) = &stored {
            reindex = old.indexed() != entry.indexed();
            if reindex {
                write_document_fts_rows(tx, Some(FTS_DELETE), *rowid, old)?;
            } else if old.snapshot_end_version == entry.snapshot_end_version {
                return Ok(*rowid);
            }
        }
        run_sql(
            tx,
            r#"INSERT INTO "document_search_content"
                 (local_id, title, structured_text, attachment_text, body_text, type_text, index_version, snapshot_end_version)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
               ON CONFLICT (local_id) DO UPDATE SET
                 title = excluded.title, structured_text = excluded.structured_text,
                 attachment_text = excluded.attachment_text, body_text = excluded.body_text,
                 type_text = excluded.type_text, index_version = excluded.index_version,
                 snapshot_end_version = excluded.snapshot_end_version"#,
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
        let rowid = if let Some((rowid, _)) = stored {
            rowid
        } else {
            read_inserted_rowid(
                tx,
                "document_search_content",
                r#"SELECT search_rowid FROM "document_search_content" WHERE local_id = ?1"#,
                &entry.local_id,
            )?
        };
        if reindex {
            write_document_fts_rows(tx, None, rowid, entry)?;
        }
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
        let Some((rowid, stored)) = read_document_search_entry(tx, local_id)? else {
            return Ok(false);
        };
        write_document_fts_rows(tx, Some(FTS_DELETE), rowid, &stored)?;
        run_sql(
            tx,
            r#"DELETE FROM "document_search_content" WHERE search_rowid = ?1"#,
            vec![SqlValue::Integer(rowid)],
        )?;
        Ok(true)
    })
}

/// Where a hybrid search looks: a content table and its two FTS5 tables, each
/// with the `bm25` weights of its columns.
struct HybridSearchSource {
    content: &'static str,
    id_column: &'static str,
    word: (&'static str, &'static str),
    trigram: (&'static str, &'static str),
}

const DOCUMENT_SEARCH: HybridSearchSource = HybridSearchSource {
    content: "document_search_content",
    id_column: "local_id",
    word: ("document_search_fts_word", "10.0, 4.0, 3.0, 2.0, 1.0"),
    trigram: ("document_search_fts_trigram", "10.0, 4.0, 3.0, 2.0"),
};

const CONTAINER_SEARCH: HybridSearchSource = HybridSearchSource {
    content: "container_search_content",
    id_column: "container_id",
    word: ("container_search_fts_word", "10.0, 1.0"),
    trigram: ("container_search_fts_trigram", "10.0"),
};

/// Lists the ids that match whole words, then those that match only a substring,
/// each once and at most `limit` in all.
fn search_hybrid<S: StoragePort + ?Sized>(
    storage: &mut S,
    raw_query: &str,
    limit: usize,
    source: &HybridSearchSource,
) -> Result<Vec<String>, RepoError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let parsed = parse_hybrid_search_query(raw_query);
    if parsed.is_empty {
        return Ok(Vec::new());
    }
    let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
    let mut seen = StringSet::new();
    let mut results = Vec::new();

    let HybridSearchSource {
        content, id_column, ..
    } = *source;
    for (index, maybe_expr) in [
        (&source.word, parsed.word_match_expr),
        (&source.trigram, parsed.trigram_match_expr),
    ] {
        if results.len() >= limit {
            break;
        }
        let (table, weights) = index;
        if let Some(expr) = maybe_expr {
            let res = exec_sql(
                storage,
                &format!(
                    r#"SELECT c.{id_column}
                       FROM "{table}" AS f
                       JOIN "{content}" AS c ON c.search_rowid = f.rowid
                       WHERE "{table}" MATCH ?1
                       ORDER BY bm25("{table}", {weights}) ASC, c.{id_column} ASC
                       LIMIT ?2"#
                ),
                vec![SqlValue::Text(expr), SqlValue::Integer(limit_i64)],
            )?;
            for row in &res.rows {
                if results.len() >= limit {
                    break;
                }
                let id = req_text(row, content, id_column)?;
                if seen.insert(id.clone()) {
                    results.push(id);
                }
            }
        }
    }
    Ok(results)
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
    search_hybrid(storage, raw_query, limit, &DOCUMENT_SEARCH)
}

/// Adds a container's text to both FTS5 tables, or, with [`FTS_DELETE`], drops
/// it from them, as [`write_document_fts_rows`] does for a document.
fn write_container_fts_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    command: Option<&str>,
    rowid: i64,
    name: &str,
    type_text: &str,
) -> Result<(), RepoError> {
    let mut bindings = vec![
        opt_text_bind(command),
        SqlValue::Integer(rowid),
        SqlValue::Text(name.to_owned()),
    ];
    run_sql(
        storage,
        r#"INSERT INTO "container_search_fts_trigram" ("container_search_fts_trigram", rowid, name)
           VALUES (?1, ?2, ?3)"#,
        bindings.clone(),
    )?;
    bindings.push(SqlValue::Text(type_text.to_owned()));
    run_sql(
        storage,
        r#"INSERT INTO "container_search_fts_word" ("container_search_fts_word", rowid, name, type_text)
           VALUES (?1, ?2, ?3, ?4)"#,
        bindings,
    )
}

/// Drops the stored text of a container from both FTS5 tables and returns its
/// `search_rowid`, or `None` when no row is stored.
fn unindex_container<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
) -> Result<Option<i64>, RepoError> {
    const TABLE: &str = "container_search_content";
    let stored = exec_sql(
        tx,
        r#"SELECT search_rowid, name, type_text FROM "container_search_content" WHERE container_id = ?1"#,
        text_binds(&[container_id]),
    )?;
    let Some(row) = stored.rows.first() else {
        return Ok(None);
    };
    let rowid = req_i64(row, TABLE, "search_rowid")?;
    let name = req_text(row, TABLE, "name")?;
    let type_text = req_text(row, TABLE, "type_text")?;
    write_container_fts_rows(tx, Some(FTS_DELETE), rowid, &name, &type_text)?;
    Ok(Some(rowid))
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
        let rowid = if let Some(rowid) = unindex_container(tx, container_id)? {
            run_sql(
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
            run_sql(
                tx,
                r#"INSERT INTO "container_search_content" (container_id, source_name, name, type_text)
                   VALUES (?1, ?2, ?3, ?4)"#,
                text_binds(&[
                    container_id,
                    source_name,
                    normalized_name,
                    CONTAINER_SEARCH_TYPE_TEXT,
                ]),
            )?;
            read_inserted_rowid(
                tx,
                "container_search_content",
                r#"SELECT search_rowid FROM "container_search_content" WHERE container_id = ?1"#,
                container_id,
            )?
        };
        write_container_fts_rows(tx, None, rowid, normalized_name, CONTAINER_SEARCH_TYPE_TEXT)?;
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
        let Some(rowid) = unindex_container(tx, container_id)? else {
            return Ok(false);
        };
        run_sql(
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
    search_hybrid(storage, raw_query, limit, &CONTAINER_SEARCH)
}
