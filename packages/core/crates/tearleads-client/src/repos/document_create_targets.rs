//! Durable tracking of `POST /documents` target containers for local-only
//! documents (`documents.document_id IS NULL`), so a retried create after an
//! own-device move can still prove its signed birth manifest belongs to this
//! device without weakening the foreign-container collision guard.

use tearleads_core::canonical::{CanonicalJson, parse_canonical_json};

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text};

const MAX_RECORDED_CREATE_TARGETS: usize = 32;

fn scope_bindings(app_kind: &str, local_id: &str) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(app_kind.to_owned()),
        SqlValue::Text(local_id.to_owned()),
    ]
}

fn read_doc_row<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Option<SqlRow>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT document_id, create_target_container_ids FROM "documents"
           WHERE app_kind = ?1 AND local_id = ?2 LIMIT 1"#,
        scope_bindings(app_kind, local_id),
    )?;
    Ok(res.rows.into_iter().next())
}

fn parse_targets_json(raw: Option<String>) -> Result<Vec<String>, RepoError> {
    let Some(text) = raw.filter(|s| !s.is_empty()) else {
        return Ok(Vec::new());
    };
    let parsed = parse_canonical_json(&text).map_err(|err| RepoError::CorruptRow {
        table: "documents",
        column: "create_target_container_ids",
        detail: format!("invalid JSON array: {err}"),
    })?;
    let Some(items) = parsed.as_array() else {
        return Err(RepoError::CorruptRow {
            table: "documents",
            column: "create_target_container_ids",
            detail: "expected JSON array of strings".to_owned(),
        });
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(cid) = item.as_str() else {
            return Err(RepoError::CorruptRow {
                table: "documents",
                column: "create_target_container_ids",
                detail: "expected string entry in JSON array".to_owned(),
            });
        };
        if !cid.is_empty() {
            out.push(cid.to_owned());
        }
    }
    Ok(out)
}

/// Lists container ids previously recorded as `POST /documents` targets for
/// `(app_kind, local_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_document_create_targets<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<String>, RepoError> {
    let Some(row) = read_doc_row(storage, app_kind, local_id)? else {
        return Ok(Vec::new());
    };
    parse_targets_json(opt_text(&row, "documents", "create_target_container_ids")?)
}

/// Durably appends `container_id` to `documents.create_target_container_ids`
/// while `document_id IS NULL`, preserving earlier attempted targets without
/// modifying `updated_at`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn record_document_create_target<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    container_id: &str,
) -> Result<(), RepoError> {
    if container_id.is_empty() {
        return Ok(());
    }
    let Some(row) = read_doc_row(storage, app_kind, local_id)? else {
        return Ok(());
    };
    if opt_text(&row, "documents", "document_id")?.is_some() {
        return Ok(());
    }
    let mut targets =
        parse_targets_json(opt_text(&row, "documents", "create_target_container_ids")?)?;
    if targets.iter().any(|existing| existing == container_id) {
        return Ok(());
    }
    // Index 0 is the first attempted `POST /documents` target — the most likely
    // birth container if the initial create committed before a lost response —
    // so when the cap is reached we keep index 0 and evict the oldest follow-up.
    while targets.len() >= MAX_RECORDED_CREATE_TARGETS {
        let _ = targets.remove(1);
    }
    targets.push(container_id.to_owned());
    let encoded = CanonicalJson::Array(
        targets
            .iter()
            .map(|cid| CanonicalJson::from(cid.as_str()))
            .collect(),
    )
    .to_canonical_string();
    let mut bindings = scope_bindings(app_kind, local_id);
    bindings.push(SqlValue::Text(encoded));
    let _ = exec_sql(
        storage,
        r#"UPDATE "documents"
           SET create_target_container_ids = ?3
           WHERE app_kind = ?1 AND local_id = ?2 AND document_id IS NULL"#,
        bindings,
    )?;
    Ok(())
}

/// Clears `documents.create_target_container_ids` once a local-only document
/// has bound to a server `document_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_document_create_targets<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"UPDATE "documents"
           SET create_target_container_ids = NULL
           WHERE app_kind = ?1 AND local_id = ?2
             AND create_target_container_ids IS NOT NULL"#,
        scope_bindings(app_kind, local_id),
    )?;
    Ok(())
}
