//! Typed SQLite repository for `document_verified_attribution` (local-first
//! earliest-accepted verified write-header attribution spans and provisional
//! `local_uncommitted` own-peer spans).

use crate::ports::{SqlRow, SqlValue, StoragePort};

pub use super::document_attribution_reducer::{
    AttributionAuthorityKind, AttributionReductionPlan, IncomingAttributionSpan,
    IncomingAttributionUpdate, LocalUncommittedAuthor, TransparencyProofCoords,
    VerifiedAttributionSpan, VerifiedPeerAuthor, apply_reduction_plan_in_memory,
    compare_peer_id_numeric, reduce_verified_attribution_spans,
    reduce_verified_attribution_spans_with_baseline, sort_attribution_spans,
};
use super::{RepoError, RowReader, exec_sql, opt_i64_bind, opt_text_bind, run_in_savepoint};

const SELECT_ATTRIBUTION_SQL: &str = r#"SELECT peer_id, start_counter, end_counter, update_id,
    receive_order, writer_user_id, writer_device_id, writer_key_fingerprint,
    author_user_id, author_device_id, author_key_fingerprint, authority_kind,
    signed_at, server_created_at, transparency_log_id, transparency_tree_size,
    transparency_leaf_index
FROM "document_verified_attribution"
WHERE app_kind = ?1 AND local_id = ?2"#;

const INSERT_ATTRIBUTION_SQL: &str = r#"INSERT INTO "document_verified_attribution" (
    app_kind, local_id, peer_id, start_counter, end_counter, update_id,
    receive_order, writer_user_id, writer_device_id, writer_key_fingerprint,
    author_user_id, author_device_id, author_key_fingerprint,
    authority_kind, signed_at, server_created_at, transparency_log_id,
    transparency_tree_size, transparency_leaf_index
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)"#;

fn decode_counter_i32(raw: i64, column: &'static str) -> Result<i32, RepoError> {
    i32::try_from(raw).map_err(|_| {
        RepoError::corrupt_row(
            "document_verified_attribution",
            column,
            format!("{column} out of i32 range: {raw}"),
        )
    })
}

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
    let author_user_id = r.opt_text("author_user_id").unwrap_or_default();
    let author_device_id = r.opt_text("author_device_id").unwrap_or_default();
    let author_key_fingerprint = r.opt_text("author_key_fingerprint").unwrap_or_default();
    let raw_authority = r.req_text("authority_kind");
    let signed_at = r.req_text("signed_at");
    let server_created_at = r.req_text("server_created_at");
    let transparency = TransparencyProofCoords {
        log_id: r.opt_text("transparency_log_id"),
        tree_size: r.opt_i64("transparency_tree_size"),
        leaf_index: r.opt_i64("transparency_leaf_index"),
    };
    let start_counter = r.take_or(|| decode_counter_i32(raw_start, "start_counter"), 0);
    let end_counter = r.take_or(|| decode_counter_i32(raw_end, "end_counter"), 0);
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
        author_user_id,
        author_device_id,
        author_key_fingerprint,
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
        SqlValue::Text(span.author_user_id.clone()),
        SqlValue::Text(span.author_device_id.clone()),
        SqlValue::Text(span.author_key_fingerprint.clone()),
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
        SELECT_ATTRIBUTION_SQL,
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
    record_document_verified_attribution_with_baseline(storage, app_kind, local_id, &[], incoming)
}

/// Atomically merges `incoming` attribution updates into
/// `document_verified_attribution` while treating `pre_covered_spans` (such as
/// a pre-v36 committed version vector baseline) as already covered.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn record_document_verified_attribution_with_baseline<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    pre_covered_spans: &[IncomingAttributionSpan],
    incoming: &[IncomingAttributionUpdate],
) -> Result<usize, RepoError> {
    if incoming.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "record_doc_attribution", |tx| {
        let existing = list_document_verified_attribution(tx, app_kind, local_id)?;
        let plan =
            reduce_verified_attribution_spans_with_baseline(&existing, pre_covered_spans, incoming);
        if plan.is_empty() {
            return Ok(0);
        }
        apply_attribution_plan(tx, app_kind, local_id, &plan)?;
        Ok(plan
            .insert_rows
            .len()
            .saturating_add(plan.backfill_server_created_at.len())
            .saturating_add(plan.backfill_transparency.len()))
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
    if !plan.backfill_server_created_at.is_empty() {
        let upd_batch: Vec<Vec<SqlValue>> = plan
            .backfill_server_created_at
            .iter()
            .map(|(peer_id, start_counter, ts)| {
                vec![
                    SqlValue::Text(ts.clone()),
                    SqlValue::Text(app_kind.to_owned()),
                    SqlValue::Text(local_id.to_owned()),
                    SqlValue::Text(peer_id.clone()),
                    SqlValue::Integer(i64::from(*start_counter)),
                ]
            })
            .collect();
        let _ = tx.exec_many(
            r#"UPDATE "document_verified_attribution"
               SET server_created_at = ?1
               WHERE app_kind = ?2 AND local_id = ?3 AND peer_id = ?4 AND start_counter = ?5
                 AND server_created_at = ''"#,
            &upd_batch,
        )?;
    }
    if !plan.backfill_transparency.is_empty() {
        let upd_batch: Vec<Vec<SqlValue>> = plan
            .backfill_transparency
            .iter()
            .map(|(peer_id, start_counter, coords)| {
                vec![
                    opt_text_bind(coords.log_id.as_deref()),
                    opt_i64_bind(coords.tree_size),
                    opt_i64_bind(coords.leaf_index),
                    SqlValue::Text(app_kind.to_owned()),
                    SqlValue::Text(local_id.to_owned()),
                    SqlValue::Text(peer_id.clone()),
                    SqlValue::Integer(i64::from(*start_counter)),
                ]
            })
            .collect();
        let _ = tx.exec_many(
            r#"UPDATE "document_verified_attribution"
               SET transparency_log_id = ?1,
                   transparency_tree_size = ?2,
                   transparency_leaf_index = ?3
               WHERE app_kind = ?4 AND local_id = ?5 AND peer_id = ?6 AND start_counter = ?7
                 AND (transparency_log_id IS NULL OR transparency_tree_size IS NULL OR transparency_leaf_index IS NULL
                      OR (transparency_log_id = ?1 AND transparency_leaf_index < ?3))"#,
            &upd_batch,
        )?;
    }
    Ok(())
}

/// Atomically replaces all `document_verified_attribution` rows for
/// `(app_kind, local_id)` from a fresh ordered stream of verified updates
/// (used when replacing a damaged local history copy from a complete verified read)
/// and clears any pre-v36 `attribution_baseline_version` marker.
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
        apply_attribution_plan(tx, app_kind, local_id, &plan)?;
        let _ = exec_sql(
            tx,
            r#"UPDATE "document_sync_progress"
               SET attribution_baseline_version = NULL
               WHERE app_kind = ?1 AND local_id = ?2
                 AND attribution_baseline_version IS NOT NULL"#,
            vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        )?;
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

/// Synthesizes an offline-readable attribution view by overlaying uncovered
/// own-peer counter frontiers (`[0, end_counter)`) as provisional
/// `local_uncommitted` spans on top of `persisted`, without mutating SQLite.
///
/// Also fills in `local_author` on any persisted `local_uncommitted` row whose
/// `writer_user_id` was blank (for edits recorded before sign-in).
#[must_use]
pub fn overlay_local_uncommitted_spans(
    persisted: &[VerifiedAttributionSpan],
    own_peer_frontiers: &[(String, i32)],
    local_author: &LocalUncommittedAuthor,
) -> Vec<VerifiedAttributionSpan> {
    overlay_local_uncommitted_spans_with_baseline(persisted, &[], own_peer_frontiers, local_author)
}

/// Like [`overlay_local_uncommitted_spans`], while treating `committed_spans`
/// (e.g. `documents.committed_version` and any pre-v36 baseline) as already
/// committed so committed counters are never mislabeled `local_uncommitted`.
#[must_use]
pub fn overlay_local_uncommitted_spans_with_baseline(
    persisted: &[VerifiedAttributionSpan],
    committed_spans: &[IncomingAttributionSpan],
    own_peer_frontiers: &[(String, i32)],
    local_author: &LocalUncommittedAuthor,
) -> Vec<VerifiedAttributionSpan> {
    let mut hydrated: Vec<VerifiedAttributionSpan> = persisted
        .iter()
        .cloned()
        .map(|mut row| {
            if row.authority_kind == AttributionAuthorityKind::LocalUncommitted
                && row.writer_user_id.is_empty()
                && !local_author.writer_user_id.is_empty()
            {
                local_author
                    .writer_user_id
                    .clone_into(&mut row.writer_user_id);
                local_author
                    .writer_device_id
                    .clone_into(&mut row.writer_device_id);
                local_author
                    .writer_key_fingerprint
                    .clone_into(&mut row.writer_key_fingerprint);
            }
            row
        })
        .collect();

    let spans: Vec<IncomingAttributionSpan> = own_peer_frontiers
        .iter()
        .filter(|(peer, end)| !peer.is_empty() && *end > 0)
        .map(|(peer, end)| IncomingAttributionSpan::plain(peer.clone(), 0, *end))
        .collect();

    if spans.is_empty() {
        sort_attribution_spans(&mut hydrated);
        return hydrated;
    }

    let incoming = IncomingAttributionUpdate {
        update_id: String::new(),
        writer_user_id: local_author.writer_user_id.clone(),
        writer_device_id: local_author.writer_device_id.clone(),
        writer_key_fingerprint: local_author.writer_key_fingerprint.clone(),
        authority_kind: AttributionAuthorityKind::LocalUncommitted,
        signed_at: String::new(),
        server_created_at: String::new(),
        transparency: TransparencyProofCoords::default(),
        spans,
    };
    let plan =
        reduce_verified_attribution_spans_with_baseline(&hydrated, committed_spans, &[incoming]);
    apply_reduction_plan_in_memory(&hydrated, &plan)
}
