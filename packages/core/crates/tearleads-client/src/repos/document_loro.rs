//! Repositories for `document_loro_windows` and `document_loro_isolation`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::verdicts_types::{DocumentVoidStage, MAX_LORO_RUNTIME_ATTEMPTS};
use super::{
    RepoError, RowReader, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_i64, opt_text,
    req_text, run_in_savepoint,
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
    let mut r = RowReader::new(row, "document_loro_windows");
    let raw_kind = r.req_text("kind");
    let (kind, counts) = match LoroWindowKind::parse(&raw_kind) {
        Some(parsed) => (parsed, r.req_bool("counts")),
        // Unknown kind fails closed: treat as non-counting Read window.
        None => (LoroWindowKind::Read, false),
    };
    let rec = DocumentLoroWindow {
        app_kind: r.req_text("app_kind"),
        local_id: r.req_text("local_id"),
        lifetime_id: r.req_text("lifetime_id"),
        window_id: r.req_text("window_id"),
        document_id: r.req_text("document_id"),
        update_ids: r.req_text("update_ids"),
        counts,
        judge: r.req_text("judge"),
        opened_at: r.req_text("opened_at"),
        kind,
    };
    r.finish(rec)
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
        text_binds(&[app_kind, local_id, exclude_lifetime_id]),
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
        text_binds(&[app_kind, local_id, lifetime_id, window_id]),
    )?;
    Ok(res.rows_affected > 0)
}

/// Returns `true` if `lifetime_id` already has any open row in
/// `document_loro_windows` across any scope.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn has_open_loro_window_for_lifetime<S: StoragePort + ?Sized>(
    storage: &mut S,
    lifetime_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 FROM "document_loro_windows" WHERE lifetime_id = ?1 LIMIT 1"#,
        text_binds(&[lifetime_id]),
    )?;
    Ok(!res.rows.is_empty())
}

/// Lists distinct `lifetime_id` values present in `document_loro_windows`
/// other than `exclude_lifetime_id`, ordered by `lifetime_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_foreign_loro_window_lifetimes<S: StoragePort + ?Sized>(
    storage: &mut S,
    exclude_lifetime_id: &str,
) -> Result<Vec<String>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT DISTINCT lifetime_id FROM "document_loro_windows"
           WHERE lifetime_id != ?1 ORDER BY lifetime_id ASC"#,
        text_binds(&[exclude_lifetime_id]),
    )?;
    res.rows
        .iter()
        .map(|row| req_text(row, "document_loro_windows", "lifetime_id"))
        .collect()
}

fn exec_loro_windows_for_lifetime<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    lifetime_id: &str,
) -> Result<u64, RepoError> {
    Ok(exec_sql(storage, sql, text_binds(&[lifetime_id]))?.rows_affected)
}

/// Deletes all `document_loro_windows` rows owned by `lifetime_id` across every
/// scope. Used when an ended lifetime closed cleanly or while hidden (`HiddenKill`)
/// or when a native engine handle closes cleanly.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_loro_windows_for_lifetime<S: StoragePort + ?Sized>(
    storage: &mut S,
    lifetime_id: &str,
) -> Result<u64, RepoError> {
    exec_loro_windows_for_lifetime(
        storage,
        r#"DELETE FROM "document_loro_windows" WHERE lifetime_id = ?1"#,
        lifetime_id,
    )
}

/// Marks all windows owned by `lifetime_id` as `counts = 0`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn mark_loro_windows_not_counting<S: StoragePort + ?Sized>(
    storage: &mut S,
    lifetime_id: &str,
) -> Result<u64, RepoError> {
    exec_loro_windows_for_lifetime(
        storage,
        r#"UPDATE "document_loro_windows" SET counts = 0 WHERE lifetime_id = ?1"#,
        lifetime_id,
    )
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
        text_binds(&[app_kind, local_id]),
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
                text_binds(&[app_kind, local_id, document_id, suspects]),
            )?;
        }
        None => {
            let _ = exec_sql(
                storage,
                r#"DELETE FROM "document_loro_isolation"
                   WHERE app_kind = ?1 AND local_id = ?2"#,
                text_binds(&[app_kind, local_id]),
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
            for table in ["document_loro_windows", "document_loro_isolation"] {
                let _ = exec_sql(
                    tx,
                    &format!(r#"DELETE FROM "{table}" WHERE app_kind = ?1 AND local_id IN ({ph})"#),
                    bindings.clone(),
                )?;
            }
        }
        Ok(())
    })
}

/// Input for [`record_loro_runtime_attempt`].
#[derive(Debug, Clone, Copy)]
pub struct LoroRuntimeAttemptInput<'a> {
    /// Local document scope `app_kind`.
    pub app_kind: &'a str,
    /// Local document scope `local_id`.
    pub local_id: &'a str,
    /// Server document ID.
    pub document_id: &'a str,
    /// Server update ID whose read terminated the process lifetime.
    pub update_id: &'a str,
    /// Running judge identifier.
    pub judge: &'a str,
    /// Diagnostic message stored on the void row.
    pub message: &'a str,
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
}

fn text_binds(values: &[&str]) -> Vec<SqlValue> {
    values
        .iter()
        .map(|s| SqlValue::Text((*s).to_owned()))
        .collect()
}

/// Records one Loro runtime failure/crash attempt for
/// `(app_kind, local_id, update_id)` under `judge`, incrementing `attempts` up
/// to [`MAX_LORO_RUNTIME_ATTEMPTS`].
///
/// Unlike [`super::verdicts::record_document_sync_verdicts`], this persists
/// attempts even before a `documents` row exists (e.g. a crash on the first
/// pull of a newly discovered document), while still refusing when an existing
/// `documents` row is bound to a different `document_id` or when a
/// deterministic non-runtime void already exists under `judge`.
///
/// Returns `Ok(Some(next_attempts))` when recorded, or `Ok(None)` when skipped.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn record_loro_runtime_attempt<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &LoroRuntimeAttemptInput<'_>,
) -> Result<Option<i64>, RepoError> {
    run_in_savepoint(storage, "record_loro_attempt", |tx| {
        let doc_res = exec_sql(
            tx,
            r#"SELECT document_id FROM "documents" WHERE app_kind = ?1 AND local_id = ?2"#,
            text_binds(&[input.app_kind, input.local_id]),
        )?;
        if let Some(doc_row) = doc_res.rows.first()
            && let Some(bound_id) = opt_text(doc_row, "documents", "document_id")?
            && bound_id != input.document_id
        {
            return Ok(None);
        }
        let existing = exec_sql(
            tx,
            r#"SELECT stage, attempts, judge FROM "document_void_updates"
               WHERE app_kind = ?1 AND local_id = ?2 AND update_id = ?3"#,
            text_binds(&[input.app_kind, input.local_id, input.update_id]),
        )?;
        let next_attempts = if let Some(row) = existing.rows.first() {
            let prev_judge = req_text(row, "document_void_updates", "judge")?;
            let prev_stage = req_text(row, "document_void_updates", "stage")?;
            let prev_attempts = opt_i64(row, "document_void_updates", "attempts")?;
            if prev_judge == input.judge {
                if prev_stage != DocumentVoidStage::LoroRuntime.as_str() {
                    return Ok(None);
                }
                prev_attempts
                    .unwrap_or(0)
                    .saturating_add(1)
                    .min(MAX_LORO_RUNTIME_ATTEMPTS)
            } else {
                1
            }
        } else {
            1
        };
        let mut bindings: Vec<SqlValue> = [
            input.app_kind,
            input.local_id,
            input.document_id,
            input.update_id,
            DocumentVoidStage::LoroRuntime.as_str(),
            input.message,
        ]
        .into_iter()
        .map(|s| SqlValue::Text(s.to_owned()))
        .collect();
        bindings.push(SqlValue::Integer(next_attempts));
        bindings.push(SqlValue::Text(input.judge.to_owned()));
        bindings.push(SqlValue::Text(input.now_iso.to_owned()));
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_void_updates" (
                 app_kind, local_id, document_id, update_id, stage, message,
                 attempts, judge, voided_at
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
               ON CONFLICT (app_kind, local_id, update_id) DO UPDATE SET
                 document_id = excluded.document_id,
                 stage = excluded.stage,
                 message = excluded.message,
                 attempts = excluded.attempts,
                 judge = excluded.judge,
                 voided_at = excluded.voided_at"#,
            bindings,
        )?;
        Ok(Some(next_attempts))
    })
}
