//! Repositories for `document_loro_windows` and `document_loro_isolation`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, req_bool, req_text,
    run_in_savepoint,
};

/// Window kind stored in `document_loro_windows.kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LoroWindowKind {
    /// Active document read window (takes ownership of the scope row).
    Read,
    /// History inspection window (only updates its own `window_id`, never clobbers `Read`).
    History,
}

impl LoroWindowKind {
    /// Canonical SQL string representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::History => "history",
        }
    }

    /// Parses SQL string (`"read"` | `"history"`).
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "read" => Some(Self::Read),
            "history" => Some(Self::History),
            _ => None,
        }
    }
}

/// Persisted row in `document_loro_windows`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentLoroWindow {
    /// App kind scope.
    pub app_kind: String,
    /// Local document id.
    pub local_id: String,
    /// Lifetime / tab / worker id.
    pub lifetime_id: String,
    /// Window instance id.
    pub window_id: String,
    /// Remote document id.
    pub document_id: String,
    /// Serialized JSON array of update ids visible in this window.
    pub update_ids: String,
    /// Whether this window counts toward suspect isolation consensus.
    pub counts: bool,
    /// Judge identifier.
    pub judge: String,
    /// ISO-8601 open timestamp.
    pub opened_at: String,
    /// Window kind (`read` | `history`).
    pub kind: LoroWindowKind,
}

fn parse_loro_window(row: &SqlRow) -> Result<DocumentLoroWindow, RepoError> {
    let table = "document_loro_windows";
    let raw_kind = req_text(row, table, "kind")?;
    let (kind, counts) = match LoroWindowKind::parse(&raw_kind) {
        Some(parsed) => (parsed, req_bool(row, table, "counts")?),
        // Unknown kind fails closed: treat as non-counting Read window.
        None => (LoroWindowKind::Read, false),
    };
    Ok(DocumentLoroWindow {
        app_kind: req_text(row, table, "app_kind")?,
        local_id: req_text(row, table, "local_id")?,
        lifetime_id: req_text(row, table, "lifetime_id")?,
        window_id: req_text(row, table, "window_id")?,
        document_id: req_text(row, table, "document_id")?,
        update_ids: req_text(row, table, "update_ids")?,
        counts,
        judge: req_text(row, table, "judge")?,
        opened_at: req_text(row, table, "opened_at")?,
        kind,
    })
}

/// Lists Loro windows for `(app_kind, local_id)` belonging to lifetimes other
/// than `exclude_lifetime_id`, ordered by `lifetime_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_foreign_loro_windows<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    exclude_lifetime_id: &str,
) -> Result<Vec<DocumentLoroWindow>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT app_kind, local_id, lifetime_id, window_id, document_id,
                  update_ids, counts, judge, opened_at, kind
           FROM "document_loro_windows"
           WHERE app_kind = ?1 AND local_id = ?2 AND lifetime_id != ?3
           ORDER BY lifetime_id ASC"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(exclude_lifetime_id.to_owned()),
        ],
    )?;
    res.rows.iter().map(parse_loro_window).collect()
}

/// Writes a `document_loro_windows` row. A `Read` window unconditionally takes
/// the scope row; a `History` window only updates if its `window_id` matches.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn write_loro_window<S: StoragePort + ?Sized>(
    storage: &mut S,
    window: &DocumentLoroWindow,
) -> Result<bool, RepoError> {
    let sql = match window.kind {
        LoroWindowKind::Read => {
            r#"INSERT INTO "document_loro_windows"
                 (app_kind, local_id, lifetime_id, window_id, document_id,
                  update_ids, counts, judge, opened_at, kind)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
               ON CONFLICT (app_kind, local_id, lifetime_id) DO UPDATE SET
                 window_id = excluded.window_id,
                 document_id = excluded.document_id,
                 update_ids = excluded.update_ids,
                 counts = excluded.counts,
                 judge = excluded.judge,
                 opened_at = excluded.opened_at,
                 kind = excluded.kind"#
        }
        LoroWindowKind::History => {
            r#"INSERT INTO "document_loro_windows"
                 (app_kind, local_id, lifetime_id, window_id, document_id,
                  update_ids, counts, judge, opened_at, kind)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
               ON CONFLICT (app_kind, local_id, lifetime_id) DO UPDATE SET
                 document_id = excluded.document_id,
                 update_ids = excluded.update_ids,
                 counts = excluded.counts,
                 judge = excluded.judge,
                 opened_at = excluded.opened_at,
                 kind = excluded.kind
               WHERE document_loro_windows.window_id = excluded.window_id"#
        }
    };
    let res = exec_sql(
        storage,
        sql,
        vec![
            SqlValue::Text(window.app_kind.clone()),
            SqlValue::Text(window.local_id.clone()),
            SqlValue::Text(window.lifetime_id.clone()),
            SqlValue::Text(window.window_id.clone()),
            SqlValue::Text(window.document_id.clone()),
            SqlValue::Text(window.update_ids.clone()),
            SqlValue::Integer(i64::from(window.counts)),
            SqlValue::Text(window.judge.clone()),
            SqlValue::Text(window.opened_at.clone()),
            SqlValue::Text(window.kind.as_str().to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// CAS-deletes a Loro window matching `(app_kind, local_id, lifetime_id, window_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_own_loro_window<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    lifetime_id: &str,
    window_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_loro_windows"
           WHERE app_kind = ?1 AND local_id = ?2 AND lifetime_id = ?3 AND window_id = ?4"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(lifetime_id.to_owned()),
            SqlValue::Text(window_id.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Marks all windows owned by `lifetime_id` as `counts = 0`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn mark_loro_windows_not_counting<S: StoragePort + ?Sized>(
    storage: &mut S,
    lifetime_id: &str,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "document_loro_windows" SET counts = 0 WHERE lifetime_id = ?1"#,
        vec![SqlValue::Text(lifetime_id.to_owned())],
    )?;
    Ok(res.rows_affected)
}

/// Persisted row in `document_loro_isolation`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentLoroIsolation {
    /// App kind scope.
    pub app_kind: String,
    /// Local document id.
    pub local_id: String,
    /// Remote document id.
    pub document_id: String,
    /// Serialized JSON list of suspect update ids.
    pub suspects: String,
}

/// Reads `document_loro_isolation` for `(app_kind, local_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_loro_isolation<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<DocumentLoroIsolation>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT app_kind, local_id, document_id, suspects
           FROM "document_loro_isolation"
           WHERE app_kind = ?1 AND local_id = ?2"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(None);
    };
    let table = "document_loro_isolation";
    Ok(Some(DocumentLoroIsolation {
        app_kind: req_text(row, table, "app_kind")?,
        local_id: req_text(row, table, "local_id")?,
        document_id: req_text(row, table, "document_id")?,
        suspects: req_text(row, table, "suspects")?,
    }))
}

/// Sets or clears (`None`) `document_loro_isolation` for `(app_kind, local_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn set_loro_isolation<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    isolation: Option<(&str, &str)>,
) -> Result<(), RepoError> {
    match isolation {
        Some((document_id, suspects)) => {
            let _ = exec_sql(
                storage,
                r#"INSERT INTO "document_loro_isolation"
                     (app_kind, local_id, document_id, suspects)
                   VALUES (?1, ?2, ?3, ?4)
                   ON CONFLICT (app_kind, local_id) DO UPDATE SET
                     document_id = excluded.document_id,
                     suspects = excluded.suspects"#,
                vec![
                    SqlValue::Text(app_kind.to_owned()),
                    SqlValue::Text(local_id.to_owned()),
                    SqlValue::Text(document_id.to_owned()),
                    SqlValue::Text(suspects.to_owned()),
                ],
            )?;
        }
        None => {
            let _ = exec_sql(
                storage,
                r#"DELETE FROM "document_loro_isolation"
                   WHERE app_kind = ?1 AND local_id = ?2"#,
                vec![
                    SqlValue::Text(app_kind.to_owned()),
                    SqlValue::Text(local_id.to_owned()),
                ],
            )?;
        }
    }
    Ok(())
}

/// Deletes both `document_loro_windows` and `document_loro_isolation` for `local_ids`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_document_loro_state<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_ids: &[String],
) -> Result<(), RepoError> {
    if local_ids.is_empty() {
        return Ok(());
    }
    run_in_savepoint(storage, "delete_doc_loro_state", |tx| {
        for chunk in local_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(2, chunk.len());
            let mut bindings = Vec::with_capacity(1 + chunk.len());
            bindings.push(SqlValue::Text(app_kind.to_owned()));
            for id in chunk {
                bindings.push(SqlValue::Text(id.clone()));
            }
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "document_loro_windows"
                       WHERE app_kind = ?1 AND local_id IN ({ph})"#
                ),
                bindings.clone(),
            )?;
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "document_loro_isolation"
                       WHERE app_kind = ?1 AND local_id IN ({ph})"#
                ),
                bindings,
            )?;
        }
        Ok(())
    })
}
