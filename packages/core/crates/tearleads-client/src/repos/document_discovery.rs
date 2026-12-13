//! Repositories for `document_discovery_sequence`,
//! `pending_document_discoveries`, `document_discovery_heads`, and
//! `document_listing_revalidations`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::container_reconcile::held_tombstone_retry_delay_ms;
pub use super::document_discovery_heads::{
    DocumentDiscoveryHead, DocumentListingRevalidation, find_document_listing_revalidation,
    forget_unheld_document_listing_revalidations, get_document_discovery_head,
    list_owed_document_listing_revalidations, request_document_listing_revalidations,
    save_document_discovery_head, settle_document_listing_revalidation,
};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_i64, req_i64, req_text,
    run_in_savepoint,
};

const DISCOVERY_SEQUENCE_ID: &str = "requests";
/// Maximum backoff deferral attempts tracked per pending document discovery.
pub const MAX_PENDING_DISCOVERY_ATTEMPTS: i64 = 8;

/// Allocates and returns the next monotonic discovery generation from
/// `document_discovery_sequence`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn begin_discovery_generation<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<i64, RepoError> {
    let res = exec_sql(
        storage,
        r#"INSERT INTO "document_discovery_sequence" (id, generation, invalidated_through)
           VALUES (?1, 1, 0)
           ON CONFLICT (id) DO UPDATE SET
             generation = document_discovery_sequence.generation + 1
           RETURNING generation"#,
        vec![SqlValue::Text(DISCOVERY_SEQUENCE_ID.to_owned())],
    )?;
    let row = res.rows.first().ok_or_else(|| RepoError::CorruptRow {
        table: "document_discovery_sequence",
        column: "generation",
        detail: "RETURNING generation yielded no row".to_owned(),
    })?;
    req_i64(row, "document_discovery_sequence", "generation")
}

/// Reads the current `invalidated_through` eviction mark (defaults to `0`).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn read_discovery_eviction_mark<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<i64, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT invalidated_through
           FROM "document_discovery_sequence"
           WHERE id = ?1"#,
        vec![SqlValue::Text(DISCOVERY_SEQUENCE_ID.to_owned())],
    )?;
    let Some(row) = res.rows.first() else {
        return Ok(0);
    };
    req_i64(row, "document_discovery_sequence", "invalidated_through")
}

/// Returns `true` if `generation` is strictly newer than `invalidated_through`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn is_discovery_generation_current<S: StoragePort + ?Sized>(
    storage: &mut S,
    generation: i64,
) -> Result<bool, RepoError> {
    Ok(generation > read_discovery_eviction_mark(storage)?)
}

/// Clears `document_discovery_heads`, advances both `generation` and
/// `invalidated_through` to fence out in-flight crawlers, and deletes matching
/// `pending_document_discoveries` on remote reset.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn clear_discovery_evidence_on_remote_reset<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[String],
    document_ids: &[String],
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "clear_discovery_reset", |tx| {
        let _ = exec_sql(tx, r#"DELETE FROM "document_discovery_heads""#, Vec::new())?;
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "document_discovery_sequence" (id, generation, invalidated_through)
               VALUES (?1, 1, 1)
               ON CONFLICT (id) DO UPDATE SET
                 generation = document_discovery_sequence.generation + 1,
                 invalidated_through = document_discovery_sequence.generation + 1"#,
            vec![SqlValue::Text(DISCOVERY_SEQUENCE_ID.to_owned())],
        )?;
        for chunk in container_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(1, chunk.len());
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "pending_document_discoveries"
                       WHERE container_id IN ({ph})"#
                ),
                chunk.iter().map(|id| SqlValue::Text(id.clone())).collect(),
            )?;
        }
        for chunk in document_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let ph = in_placeholders(1, chunk.len());
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "pending_document_discoveries"
                       WHERE document_id IN ({ph})"#
                ),
                chunk.iter().map(|id| SqlValue::Text(id.clone())).collect(),
            )?;
        }
        Ok(())
    })
}

/// Input entry for [`stage_pending_document_discoveries`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagePendingDiscoveryInput {
    /// Owning container id.
    pub container_id: String,
    /// Document id.
    pub document_id: String,
    /// Advertised access epoch.
    pub access_epoch: i64,
    /// Serialized discovery input JSON (may carry `"requiresCurrentHead": true`).
    pub input_json: String,
}

/// Persisted row in `pending_document_discoveries`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingDocumentDiscovery {
    /// Owning container id.
    pub container_id: String,
    /// Document id.
    pub document_id: String,
    /// Advertised access epoch.
    pub access_epoch: i64,
    /// Discovery generation fencing stale writes.
    pub generation: i64,
    /// Serialized discovery input JSON (may carry `"requiresCurrentHead": true`).
    pub input_json: String,
    /// Epoch milliseconds when next eligible for retry (`0` = due immediately).
    pub retry_at: i64,
    /// Deferral attempts recorded so far.
    pub attempts: i64,
}

fn parse_pending_discovery(row: &SqlRow) -> Result<PendingDocumentDiscovery, RepoError> {
    let table = "pending_document_discoveries";
    Ok(PendingDocumentDiscovery {
        container_id: req_text(row, table, "container_id")?,
        document_id: req_text(row, table, "document_id")?,
        access_epoch: req_i64(row, table, "access_epoch")?,
        generation: req_i64(row, table, "generation")?,
        input_json: req_text(row, table, "input_json")?,
        retry_at: req_i64(row, table, "retry_at")?,
        attempts: req_i64(row, table, "attempts")?,
    })
}

fn assert_valid_json<S: StoragePort + ?Sized>(tx: &mut S, raw_json: &str) -> Result<(), RepoError> {
    let res = exec_sql(
        tx,
        "SELECT json_valid(?1) AS valid",
        vec![SqlValue::Text(raw_json.to_owned())],
    )?;
    let valid = res
        .rows
        .first()
        .map(|row| req_i64(row, "pending_document_discoveries", "valid"))
        .transpose()?
        .unwrap_or(0);
    if valid != 1 {
        return Err(RepoError::InvalidInput(
            "pending document discovery input_json must be valid JSON".to_owned(),
        ));
    }
    Ok(())
}

fn resolve_sticky_discovery_input<S: StoragePort + ?Sized>(
    tx: &mut S,
    stored_json: &str,
    incoming_json: &str,
) -> Result<(String, bool), RepoError> {
    assert_valid_json(tx, incoming_json)?;
    let res = exec_sql(
        tx,
        r"WITH merged_cte AS (
            SELECT CASE
              WHEN json_valid(?1)
               AND json_extract(?1, '$.requiresCurrentHead') = 1
              THEN json_set(?2, '$.requiresCurrentHead', json('true'))
              ELSE ?2
            END AS merged
          )
          SELECT merged,
                 CASE WHEN json_valid(?1) AND json(?1) = json(merged) THEN 1 ELSE 0 END AS unchanged
          FROM merged_cte",
        vec![
            SqlValue::Text(stored_json.to_owned()),
            SqlValue::Text(incoming_json.to_owned()),
        ],
    )?;
    let row = res.rows.first().ok_or_else(|| RepoError::CorruptRow {
        table: "pending_document_discoveries",
        column: "input_json",
        detail: "failed to evaluate sticky requiresCurrentHead merge".to_owned(),
    })?;
    let merged = req_text(row, "pending_document_discoveries", "merged")?;
    let unchanged = req_i64(row, "pending_document_discoveries", "unchanged")? == 1;
    Ok((merged, unchanged))
}

/// Stages pending document discoveries guarded by `generation > invalidated_through`.
///
/// Preserves sticky `$.requiresCurrentHead = true` across updates, preserves
/// retry backoff when the effective `input_json` is unchanged, marks
/// `conflicting_doc_ids` as requiring current head, and deletes `removed_pairs`
/// whose `generation <= generation`.
///
/// Returns `false` (no-op) if `generation` has already been invalidated.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn stage_pending_document_discoveries<S: StoragePort + ?Sized>(
    storage: &mut S,
    entries: &[StagePendingDiscoveryInput],
    generation: i64,
    removed_pairs: &[(String, String)],
    conflicting_doc_ids: &[String],
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "stage_pending_discoveries", |tx| {
        if !is_discovery_generation_current(tx, generation)? {
            return Ok(false);
        }
        for entry in entries {
            let existing = exec_sql(
                tx,
                r#"SELECT generation, input_json, retry_at, attempts
                   FROM "pending_document_discoveries"
                   WHERE container_id = ?1 AND document_id = ?2"#,
                vec![
                    SqlValue::Text(entry.container_id.clone()),
                    SqlValue::Text(entry.document_id.clone()),
                ],
            )?;
            let (effective_json, retry_at, attempts) = if let Some(row) = existing.rows.first() {
                let stored_gen = req_i64(row, "pending_document_discoveries", "generation")?;
                if stored_gen > generation {
                    continue;
                }
                let stored_json = req_text(row, "pending_document_discoveries", "input_json")?;
                let stored_retry = req_i64(row, "pending_document_discoveries", "retry_at")?;
                let stored_attempts = req_i64(row, "pending_document_discoveries", "attempts")?;
                let (merged, unchanged) =
                    resolve_sticky_discovery_input(tx, &stored_json, &entry.input_json)?;
                if unchanged {
                    (merged, stored_retry, stored_attempts)
                } else {
                    (merged, 0, 0)
                }
            } else {
                assert_valid_json(tx, &entry.input_json)?;
                (entry.input_json.clone(), 0, 0)
            };
            let _ = exec_sql(
                tx,
                r#"INSERT INTO "pending_document_discoveries"
                     (container_id, document_id, access_epoch, generation, input_json, retry_at, attempts)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                   ON CONFLICT (container_id, document_id) DO UPDATE SET
                     access_epoch = excluded.access_epoch,
                     generation = excluded.generation,
                     input_json = excluded.input_json,
                     retry_at = excluded.retry_at,
                     attempts = excluded.attempts"#,
                vec![
                    SqlValue::Text(entry.container_id.clone()),
                    SqlValue::Text(entry.document_id.clone()),
                    SqlValue::Integer(entry.access_epoch),
                    SqlValue::Integer(generation),
                    SqlValue::Text(effective_json),
                    SqlValue::Integer(retry_at),
                    SqlValue::Integer(attempts),
                ],
            )?;
        }
        for doc_id in conflicting_doc_ids {
            // Preserve retry_at and attempts backoff across conflict flags (matches TS).
            let _ = exec_sql(
                tx,
                r#"UPDATE "pending_document_discoveries"
                   SET input_json = json_set(input_json, '$.requiresCurrentHead', json('true'))
                   WHERE document_id = ?1
                     AND generation <= ?2
                     AND json_valid(input_json)"#,
                vec![
                    SqlValue::Text(doc_id.clone()),
                    SqlValue::Integer(generation),
                ],
            )?;
        }
        for (container_id, document_id) in removed_pairs {
            let _ = exec_sql(
                tx,
                r#"DELETE FROM "pending_document_discoveries"
                   WHERE container_id = ?1 AND document_id = ?2 AND generation <= ?3"#,
                vec![
                    SqlValue::Text(container_id.clone()),
                    SqlValue::Text(document_id.clone()),
                    SqlValue::Integer(generation),
                ],
            )?;
        }
        Ok(true)
    })
}

/// Lists due `pending_document_discoveries` for `container_ids` where `retry_at <= now_ms`,
/// ordered by `retry_at ASC, document_id ASC, container_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_due_pending_discoveries<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[String],
    now_ms: i64,
    limit: i64,
) -> Result<Vec<PendingDocumentDiscovery>, RepoError> {
    if container_ids.is_empty() || limit <= 0 {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for chunk in container_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let ph = in_placeholders(1, chunk.len());
        let now_idx = chunk.len() + 1;
        let limit_idx = now_idx + 1;
        let mut bindings: Vec<SqlValue> =
            chunk.iter().map(|id| SqlValue::Text(id.clone())).collect();
        bindings.push(SqlValue::Integer(now_ms));
        bindings.push(SqlValue::Integer(limit));
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT container_id, document_id, access_epoch, generation,
                          input_json, retry_at, attempts
                   FROM "pending_document_discoveries"
                   WHERE container_id IN ({ph}) AND retry_at <= ?{now_idx}
                   ORDER BY retry_at ASC, document_id ASC, container_id ASC
                   LIMIT ?{limit_idx}"#
            ),
            bindings,
        )?;
        for row in &res.rows {
            out.push(parse_pending_discovery(row)?);
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut out, |a, b| {
        a.retry_at
            .cmp(&b.retry_at)
            .then_with(|| a.document_id.cmp(&b.document_id))
            .then_with(|| a.container_id.cmp(&b.container_id))
    });
    if let Ok(cap) = usize::try_from(limit) {
        out.truncate(cap);
    }
    Ok(out)
}

/// Defers a matching pending discovery with exponential backoff (capped at
/// [`MAX_PENDING_DISCOVERY_ATTEMPTS`]), gated by `generation`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn defer_pending_discovery<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    document_id: &str,
    expected_input_json: &str,
    generation: i64,
    now_ms: i64,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "defer_pending_discovery", |tx| {
        if !is_discovery_generation_current(tx, generation)? {
            return Ok(false);
        }
        let cur = exec_sql(
            tx,
            r#"SELECT attempts FROM "pending_document_discoveries"
               WHERE container_id = ?1 AND document_id = ?2 AND input_json = ?3"#,
            vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(document_id.to_owned()),
                SqlValue::Text(expected_input_json.to_owned()),
            ],
        )?;
        let Some(row) = cur.rows.first() else {
            return Ok(false);
        };
        let next_attempts = req_i64(row, "pending_document_discoveries", "attempts")?
            .saturating_add(1)
            .min(MAX_PENDING_DISCOVERY_ATTEMPTS);
        let next_retry = now_ms.saturating_add(held_tombstone_retry_delay_ms(next_attempts));
        let res = exec_sql(
            tx,
            r#"UPDATE "pending_document_discoveries"
               SET attempts = ?4, retry_at = ?5
               WHERE container_id = ?1 AND document_id = ?2 AND input_json = ?3"#,
            vec![
                SqlValue::Text(container_id.to_owned()),
                SqlValue::Text(document_id.to_owned()),
                SqlValue::Text(expected_input_json.to_owned()),
                SqlValue::Integer(next_attempts),
                SqlValue::Integer(next_retry),
            ],
        )?;
        Ok(res.rows_affected > 0)
    })
}

/// CAS-acknowledges (deletes) pending discoveries matching exact
/// `(container_id, document_id, input_json)` gated by `generation`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn acknowledge_pending_discoveries<S: StoragePort + ?Sized>(
    storage: &mut S,
    items: &[(String, String, String)],
    generation: i64,
) -> Result<u64, RepoError> {
    if items.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "ack_pending_discoveries", |tx| {
        if !is_discovery_generation_current(tx, generation)? {
            return Ok(0);
        }
        let mut deleted = 0_u64;
        for (container_id, document_id, input_json) in items {
            let res = exec_sql(
                tx,
                r#"DELETE FROM "pending_document_discoveries"
                   WHERE container_id = ?1 AND document_id = ?2 AND input_json = ?3"#,
                vec![
                    SqlValue::Text(container_id.clone()),
                    SqlValue::Text(document_id.clone()),
                    SqlValue::Text(input_json.clone()),
                ],
            )?;
            deleted = deleted.saturating_add(res.rows_affected);
        }
        Ok(deleted)
    })
}

/// Returns the earliest `retry_at` remaining among `container_ids`, if any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn next_pending_discovery_retry_at<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[String],
) -> Result<Option<i64>, RepoError> {
    if container_ids.is_empty() {
        return Ok(None);
    }
    let mut min_retry: Option<i64> = None;
    for chunk in container_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let ph = in_placeholders(1, chunk.len());
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT MIN(retry_at) AS min_retry
                   FROM "pending_document_discoveries"
                   WHERE container_id IN ({ph})"#
            ),
            chunk.iter().map(|id| SqlValue::Text(id.clone())).collect(),
        )?;
        if let Some(row) = res.rows.first()
            && let Some(val) = opt_i64(row, "pending_document_discoveries", "min_retry")?
        {
            min_retry = Some(min_retry.map_or(val, |prev| prev.min(val)));
        }
    }
    Ok(min_retry)
}
