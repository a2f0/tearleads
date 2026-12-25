//! Later canonical local SQLite schema migration steps (v26+).

use crate::ports::StoragePort;

use super::migrations::SchemaError;
use super::migrations_registry::{add_column_if_missing, exec_plain, has_table};

const STEP_26_DOCUMENT_FTS_WORD_DDL: &str = r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_word" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  type_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#;

const STEP_26_CONTAINER_FTS_WORD_DDL: &str = r#"CREATE VIRTUAL TABLE IF NOT EXISTS "container_search_fts_word" USING fts5(
  name,
  type_text,
  content='container_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#;

pub(super) fn step_26_add_search_type_text<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    let had_doc_word_fts = has_table(storage, "document_search_fts_word")?;
    let had_ctr_word_fts = has_table(storage, "container_search_fts_word")?;
    exec_plain(
        storage,
        r#"DROP TABLE IF EXISTS "document_search_fts_word""#,
    )?;
    exec_plain(
        storage,
        r#"DROP TABLE IF EXISTS "container_search_fts_word""#,
    )?;
    if has_table(storage, "document_search_content")? {
        add_column_if_missing(
            storage,
            "document_search_content",
            "type_text",
            "TEXT NOT NULL DEFAULT ''",
        )?;
        if had_doc_word_fts {
            exec_plain(storage, STEP_26_DOCUMENT_FTS_WORD_DDL)?;
            exec_plain(
                storage,
                r#"INSERT INTO "document_search_fts_word"("document_search_fts_word") VALUES('rebuild')"#,
            )?;
        }
    }
    if has_table(storage, "container_search_content")? {
        add_column_if_missing(
            storage,
            "container_search_content",
            "type_text",
            "TEXT NOT NULL DEFAULT ''",
        )?;
        if had_ctr_word_fts {
            exec_plain(storage, STEP_26_CONTAINER_FTS_WORD_DDL)?;
            exec_plain(
                storage,
                r#"INSERT INTO "container_search_fts_word"("container_search_fts_word") VALUES('rebuild')"#,
            )?;
        }
    }
    Ok(())
}

pub(super) fn step_30_add_blob_thumbnail_retry_budget<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<(), SchemaError> {
    add_column_if_missing(
        storage,
        "blob_thumbnails",
        "renderer_version",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(
        storage,
        "blob_thumbnails",
        "attempt_count",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(storage, "blob_thumbnails", "next_retry_at_ms", "INTEGER")
}
