//! Typed SQLite repository for `document_verified_attribution` (local-first
//! earliest-accepted verified write-header attribution spans and provisional
//! `local_uncommitted` own-peer spans).

use crate::ports::{SqlRow, SqlValue, StoragePort};

pub use super::document_attribution_reducer::{
    AttributionAuthorityKind, AttributionReductionPlan, IncomingAttributionSpan,
    IncomingAttributionUpdate, LocalUncommittedAuthor, TransparencyProofCoords,
    VerifiedAttributionSpan, apply_reduction_plan_in_memory, compare_peer_id_numeric,
    overlay_local_uncommitted_spans, reduce_verified_attribution_spans, sort_attribution_spans,
};
use super::{RepoError, RowReader, exec_sql, opt_i64_bind, opt_text_bind, run_in_savepoint};

const SELECT_ATTRIBUTION_COLS: &str = "peer_id, start_counter, end_counter, update_id, \
    receive_order, writer_user_id, writer_device_id, writer_key_fingerprint, authority_kind, \
    signed_at, server_created_at, transparency_log_id, transparency_tree_size, \
    transparency_leaf_index";

const INSERT_ATTRIBUTION_SQL: &str = r#"INSERT INTO "document_verified_attribution" (
    app_kind, local_id, peer_id, start_counter, end_counter, update_id,
    receive_order, writer_user_id, writer_device_id, writer_key_fingerprint,
    authority_kind, signed_at, server_created_at, transparency_log_id,
    transparency_tree_size, transparency_leaf_index
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)"#;

fn decode_attribution_row(row: &SqlRow) -> Result<VerifiedAttributionSpan, RepoError> {
    let mut r = RowReader::new(row, "document_verified_attribution");
    let peer_id = r.req_text("peer_id");
    let raw_start = r.req_i64("start_counter");
    let raw_end = r.req_i64("end_counter");
    let update_id = r.req_text("update_id");
    let receive_order = r.req_i64("receive_order");
    let writer_user_id = r.req_text("writer_user_id");
    let writer_device_id = r.req_text("writer_device_id");
    let writer_key_fingerprint = r.req_text("writer_key_fingerprint");
    let raw_authority = r.req_text("authority_kind");
    let signed_at = r.req_text("signed_at");
    let server_created_at = r.req_text("server_created_at");
    let transparency = TransparencyProofCoords {
        log_id: r.opt_text("transparency_log_id"),
        tree_size: r.opt_i64("transparency_tree_size"),
        leaf_index: r.opt_i64("transparency_leaf_index"),
    };
    let start_counter = r.take_or(
        || {
            i32::try_from(raw_start).map_err(|_| {
                RepoError::corrupt_row(
                    "document_verified_attribution",
                    "start_counter",
                    format!("start_counter out of i32 range: {raw_start}"),
                )
            })
        },
        0,
    );
    let end_counter = r.take_or(
        || {
            i32::try_from(raw_end).map_err(|_| {
                RepoError::corrupt_row(
                    "document_verified_attribution",
                    "end_counter",
                    format!("end_counter out of i32 range: {raw_end}"),
                )
            })
        },
        0,
    );
    let authority_kind = r.take_or(
        || {
            AttributionAuthorityKind::parse(&raw_authority).ok_or_else(|| {
                RepoError::corrupt_row(
                    "document_verified_attribution",
                    "authority_kind",
                    format!("unknown authority_kind '{raw_authority}'"),
                )
            })
        },
        AttributionAuthorityKind::Direct,
    );
    r.finish(VerifiedAttributionSpan {
        peer_id,
        start_counter,
        end_counter,
        update_id,
        receive_order,
        writer_user_id,
        writer_device_id,
        writer_key_fingerprint,
        authority_kind,
        signed_at,
        server_created_at,
        transparency,
    })
}

fn encode_insert_bindings(
    app_kind: &str,
    local_id: &str,
    span: &VerifiedAttributionSpan,
) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(app_kind.to_owned()),
        SqlValue::Text(local_id.to_owned()),
        SqlValue::Text(span.peer_id.clone()),
        SqlValue::Integer(i64::from(span.start_counter)),
        SqlValue::Integer(i64::from(span.end_counter)),
        SqlValue::Text(span.update_id.clone()),
        SqlValue::Integer(span.receive_order),
        SqlValue::Text(span.writer_user_id.clone()),
        SqlValue::Text(span.writer_device_id.clone()),
        SqlValue::Text(span.writer_key_fingerprint.clone()),
        SqlValue::Text(span.authority_kind.as_str().to_owned()),
        SqlValue::Text(span.signed_at.clone()),
        SqlValue::Text(span.server_created_at.clone()),
        opt_text_bind(span.transparency.log_id.as_deref()),
        opt_i64_bind(span.transparency.tree_size),
        opt_i64_bind(span.transparency.leaf_index),
    ]
}

/// Lists all persisted `document_verified_attribution` spans for `(app_kind, local_id)`,
/// canonically ordered by numeric `peer_id` then ascending `start_counter`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_document_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<Vec<VerifiedAttributionSpan>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_ATTRIBUTION_COLS}
               FROM "document_verified_attribution"
               WHERE app_kind = ?1 AND local_id = ?2"#
        ),
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    let mut rows = Vec::with_capacity(res.rows.len());
    for row in &res.rows {
        rows.push(decode_attribution_row(row)?);
    }
    sort_attribution_spans(&mut rows);
    Ok(rows)
}

/// Atomically merges `incoming` attribution updates into
/// `document_verified_attribution` for `(app_kind, local_id)` using
/// [`reduce_verified_attribution_spans`] inside a savepoint.
///
/// Returns the number of newly inserted/replacement rows written.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn record_document_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    incoming: &[IncomingAttributionUpdate],
) -> Result<usize, RepoError> {
    if incoming.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "record_doc_attribution", |tx| {
        let existing = list_document_verified_attribution(tx, app_kind, local_id)?;
        let plan = reduce_verified_attribution_spans(&existing, incoming);
        if plan.is_empty() {
            return Ok(0);
        }
        apply_attribution_plan(tx, app_kind, local_id, &plan)?;
        Ok(plan.insert_rows.len())
    })
}

fn apply_attribution_plan<S: StoragePort + ?Sized>(
    tx: &mut S,
    app_kind: &str,
    local_id: &str,
    plan: &AttributionReductionPlan,
) -> Result<(), RepoError> {
    if !plan.delete_keys.is_empty() {
        let del_batch: Vec<Vec<SqlValue>> = plan
            .delete_keys
            .iter()
            .map(|(peer_id, start_counter)| {
                vec![
                    SqlValue::Text(app_kind.to_owned()),
                    SqlValue::Text(local_id.to_owned()),
                    SqlValue::Text(peer_id.clone()),
                    SqlValue::Integer(i64::from(*start_counter)),
                ]
            })
            .collect();
        let _ = tx.exec_many(
            r#"DELETE FROM "document_verified_attribution"
               WHERE app_kind = ?1 AND local_id = ?2 AND peer_id = ?3 AND start_counter = ?4"#,
            &del_batch,
        )?;
    }
    if !plan.insert_rows.is_empty() {
        let ins_batch: Vec<Vec<SqlValue>> = plan
            .insert_rows
            .iter()
            .map(|row| encode_insert_bindings(app_kind, local_id, row))
            .collect();
        let _ = tx.exec_many(INSERT_ATTRIBUTION_SQL, &ins_batch)?;
    }
    Ok(())
}

/// Atomically replaces all `document_verified_attribution` rows for
/// `(app_kind, local_id)` from a fresh ordered stream of verified updates
/// (used when replacing a damaged local history copy from a complete verified read).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn replace_document_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    incoming: &[IncomingAttributionUpdate],
) -> Result<usize, RepoError> {
    let plan = reduce_verified_attribution_spans(&[], incoming);
    run_in_savepoint(storage, "replace_doc_attribution", |tx| {
        let _ = delete_document_verified_attribution(tx, app_kind, local_id)?;
        if !plan.insert_rows.is_empty() {
            let ins_batch: Vec<Vec<SqlValue>> = plan
                .insert_rows
                .iter()
                .map(|row| encode_insert_bindings(app_kind, local_id, row))
                .collect();
            let _ = tx.exec_many(INSERT_ATTRIBUTION_SQL, &ins_batch)?;
        }
        Ok(plan.insert_rows.len())
    })
}

/// Deletes all `document_verified_attribution` rows for `(app_kind, local_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_document_verified_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_verified_attribution" WHERE app_kind = ?1 AND local_id = ?2"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    Ok(res.rows_affected)
}

/// Deletes only provisional `local_uncommitted` spans for `(app_kind, local_id)`,
/// preserving all cryptographically verified spans (e.g. during peer-refusal rebase).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_local_uncommitted_attribution<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "document_verified_attribution"
           WHERE app_kind = ?1 AND local_id = ?2 AND authority_kind = ?3"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(
                AttributionAuthorityKind::LocalUncommitted
                    .as_str()
                    .to_owned(),
            ),
        ],
    )?;
    Ok(res.rows_affected)
}

/// Clears `document_verified_attribution` for `(app_kind, local_id)` when its
/// stored `document_sync_progress.document_id` differs from `next_document_id`
/// (server document rebind).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub(crate) fn clear_attribution_if_progress_rebound<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    next_document_id: &str,
) -> Result<bool, RepoError> {
    let rebound = exec_sql(
        storage,
        r#"SELECT 1 FROM "document_sync_progress"
           WHERE app_kind = ?1 AND local_id = ?2 AND document_id <> ?3
           LIMIT 1"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(next_document_id.to_owned()),
        ],
    )?;
    if rebound.rows.is_empty() {
        return Ok(false);
    }
    let _ = delete_document_verified_attribution(storage, app_kind, local_id)?;
    Ok(true)
}
