//! Repositories for `container_document_tombstone_holds`,
//! `container_metadata_revalidations`, `dormant_container_metadata`, and
//! `dormant_metadata_sweep_requests`.

use crate::ports::{SqlRow, SqlValue, StoragePort};
use tearleads_core::canonical::StringSet;

pub use super::dormant_metadata::{
    DormantContainerMetadata, DormantMetadataSweepRequest, claim_dormant_metadata_sweep_attempt,
    clear_dormant_container_metadata, complete_dormant_metadata_sweep_request,
    list_dormant_container_metadata_by_org, list_dormant_metadata_sweep_requests,
    list_dormant_organization_ids, request_dormant_metadata_sweeps_for_user,
    retain_dormant_container_metadata,
};
use super::intents::LocalIntentLane;
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, req_bool, req_i64, req_text,
    run_in_savepoint,
};

/// Base retry delay (`15 min`) for held container-document tombstones.
pub const HELD_TOMBSTONE_RETRY_INTERVAL_MS: i64 = 15 * 60 * 1000;
/// Maximum exponential backoff doublings (`2^7 * 15 min = 32 h`).
pub const HELD_TOMBSTONE_MAX_BACKOFF_DOUBLINGS: u32 = 7;

/// Computes exponential retry delay in milliseconds for `attempts` (capped at 32h).
#[must_use]
pub fn held_tombstone_retry_delay_ms(attempts: i64) -> i64 {
    let shift = u32::try_from(attempts.saturating_sub(1).max(0))
        .unwrap_or(HELD_TOMBSTONE_MAX_BACKOFF_DOUBLINGS)
        .min(HELD_TOMBSTONE_MAX_BACKOFF_DOUBLINGS);
    HELD_TOMBSTONE_RETRY_INTERVAL_MS.saturating_mul(1_i64 << shift)
}

/// Persisted hold row in `container_document_tombstone_holds`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerDocumentTombstoneHold {
    /// Document id.
    pub document_id: String,
    /// Container id.
    pub container_id: String,
    /// ISO-8601 server tombstone timestamp.
    pub tombstoned_at: String,
    /// Number of verification attempts recorded.
    pub attempts: i64,
    /// Whether the document is currently hidden in this container (`false` once refuted).
    pub hidden: bool,
    /// ISO-8601 local update timestamp.
    pub updated_at: String,
}

/// Attempt mode for [`TombstoneHoldInput`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TombstoneHoldMode {
    /// Deferred listing hold: inserts `attempts = 0` and only refreshes
    /// `tombstoned_at` on conflict.
    Deferred {
        /// Whether the listing already refuted hiding (`hidden = 0`).
        refuted: bool,
    },
    /// Verification attempt: inserts `attempts = 1` and advances `attempts`,
    /// `updated_at`, and `MIN(hidden, excluded.hidden)` on conflict.
    Attempted {
        /// Whether verification refuted hiding (`hidden = 0`).
        refuted: bool,
    },
}

/// Input entry for [`hold_container_document_tombstones`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TombstoneHoldInput {
    /// Document id.
    pub document_id: String,
    /// Container id.
    pub container_id: String,
    /// Server tombstone timestamp.
    pub tombstoned_at: String,
    /// Deferred vs attempted hold mode and refuted visibility state.
    pub mode: TombstoneHoldMode,
}

fn parse_hold_row(row: &SqlRow) -> Result<ContainerDocumentTombstoneHold, RepoError> {
    let table = "container_document_tombstone_holds";
    Ok(ContainerDocumentTombstoneHold {
        document_id: req_text(row, table, "document_id")?,
        container_id: req_text(row, table, "container_id")?,
        tombstoned_at: req_text(row, table, "tombstoned_at")?,
        attempts: req_i64(row, table, "attempts")?,
        hidden: req_bool(row, table, "hidden")?,
        updated_at: req_text(row, table, "updated_at")?,
    })
}

/// Records or advances container-document tombstone holds in a `SAVEPOINT`.
///
/// Skips documents that currently have a pending `'document.placement'` intent
/// in `local_intents` (`ProtectPendingTombstones`). Preserves refuted visibility
/// (`MIN(stored.hidden, excluded.hidden)`) so a refuted hold never hides again.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn hold_container_document_tombstones<S: StoragePort + ?Sized>(
    storage: &mut S,
    entries: &[TombstoneHoldInput],
    now_iso: &str,
) -> Result<usize, RepoError> {
    if entries.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "hold_doc_tombstones", |tx| {
        let doc_ids: Vec<String> = tearleads_core::canonical::StringSet::from_iter(
            entries.iter().map(|e| e.document_id.clone()),
        )
        .into_iter()
        .collect();
        let mut protected = StringSet::new();
        for chunk in doc_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let placeholders = in_placeholders(2, chunk.len());
            let mut bindings = Vec::with_capacity(1 + chunk.len());
            bindings.push(SqlValue::Text(
                LocalIntentLane::DocumentPlacement.as_str().to_owned(),
            ));
            for id in chunk {
                bindings.push(SqlValue::Text(id.clone()));
            }
            let protected_res = exec_sql(
                tx,
                &format!(
                    r#"SELECT subject_id FROM "local_intents"
                       WHERE lane = ?1 AND subject_id IN ({placeholders})"#
                ),
                bindings,
            )?;
            for row in &protected_res.rows {
                protected.insert(req_text(row, "local_intents", "subject_id")?);
            }
        }

        let mut written = 0_usize;
        for entry in entries {
            if protected.contains(&entry.document_id) {
                continue;
            }
            match entry.mode {
                TombstoneHoldMode::Deferred { refuted } => {
                    let hidden_int = i64::from(!refuted);
                    let _ = exec_sql(
                        tx,
                        r#"INSERT INTO "container_document_tombstone_holds"
                             (document_id, container_id, tombstoned_at, attempts, hidden, updated_at)
                           VALUES (?1, ?2, ?3, 0, ?4, ?5)
                           ON CONFLICT (document_id, container_id) DO UPDATE SET
                             tombstoned_at = excluded.tombstoned_at"#,
                        vec![
                            SqlValue::Text(entry.document_id.clone()),
                            SqlValue::Text(entry.container_id.clone()),
                            SqlValue::Text(entry.tombstoned_at.clone()),
                            SqlValue::Integer(hidden_int),
                            SqlValue::Text(now_iso.to_owned()),
                        ],
                    )?;
                }
                TombstoneHoldMode::Attempted { refuted } => {
                    let hidden_int = i64::from(!refuted);
                    let _ = exec_sql(
                        tx,
                        r#"INSERT INTO "container_document_tombstone_holds"
                             (document_id, container_id, tombstoned_at, attempts, hidden, updated_at)
                           VALUES (?1, ?2, ?3, 1, ?4, ?5)
                           ON CONFLICT (document_id, container_id) DO UPDATE SET
                             tombstoned_at = excluded.tombstoned_at,
                             updated_at = excluded.updated_at,
                             hidden = MIN(container_document_tombstone_holds.hidden, excluded.hidden),
                             attempts = container_document_tombstone_holds.attempts + 1"#,
                        vec![
                            SqlValue::Text(entry.document_id.clone()),
                            SqlValue::Text(entry.container_id.clone()),
                            SqlValue::Text(entry.tombstoned_at.clone()),
                            SqlValue::Integer(hidden_int),
                            SqlValue::Text(now_iso.to_owned()),
                        ],
                    )?;
                }
            }
            written += 1;
        }
        Ok(written)
    })
}

/// Marks existing tombstone holds as refuted (`hidden = 0`).
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn refute_container_document_tombstone_holds<S: StoragePort + ?Sized>(
    storage: &mut S,
    pairs: &[(String, String)],
) -> Result<u64, RepoError> {
    if pairs.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "refute_doc_tombstones", |tx| {
        let mut updated = 0_u64;
        for (document_id, container_id) in pairs {
            let res = exec_sql(
                tx,
                r#"UPDATE "container_document_tombstone_holds"
                   SET hidden = 0
                   WHERE document_id = ?1 AND container_id = ?2"#,
                vec![
                    SqlValue::Text(document_id.clone()),
                    SqlValue::Text(container_id.clone()),
                ],
            )?;
            updated = updated.saturating_add(res.rows_affected);
        }
        Ok(updated)
    })
}

/// Lists all tombstone holds (both hidden and visible refuted retries) for
/// `container_ids`, ordered by `container_id ASC, document_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_tombstone_holds_for_containers<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[String],
) -> Result<Vec<ContainerDocumentTombstoneHold>, RepoError> {
    if container_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for chunk in container_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let placeholders = in_placeholders(1, chunk.len());
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT document_id, container_id, tombstoned_at, attempts, hidden, updated_at
                   FROM "container_document_tombstone_holds"
                   WHERE container_id IN ({placeholders})
                   ORDER BY container_id ASC, document_id ASC"#
            ),
            chunk.iter().map(|id| SqlValue::Text(id.clone())).collect(),
        )?;
        for row in &res.rows {
            out.push(parse_hold_row(row)?);
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut out, |a, b| {
        a.container_id
            .cmp(&b.container_id)
            .then_with(|| a.document_id.cmp(&b.document_id))
    });
    Ok(out)
}

/// Lists currently hidden (`hidden = 1`) tombstone holds for `document_ids`,
/// ordered by `document_id ASC, container_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_hidden_tombstone_holds_for_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_ids: &[String],
) -> Result<Vec<ContainerDocumentTombstoneHold>, RepoError> {
    if document_ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for chunk in document_ids.chunks(SQLITE_IN_BATCH_SIZE) {
        let placeholders = in_placeholders(1, chunk.len());
        let res = exec_sql(
            storage,
            &format!(
                r#"SELECT document_id, container_id, tombstoned_at, attempts, hidden, updated_at
                   FROM "container_document_tombstone_holds"
                   WHERE hidden = 1 AND document_id IN ({placeholders})
                   ORDER BY document_id ASC, container_id ASC"#
            ),
            chunk.iter().map(|id| SqlValue::Text(id.clone())).collect(),
        )?;
        for row in &res.rows {
            out.push(parse_hold_row(row)?);
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut out, |a, b| {
        a.document_id
            .cmp(&b.document_id)
            .then_with(|| a.container_id.cmp(&b.container_id))
    });
    Ok(out)
}

/// Deletes tombstone holds for specific `(document_id, container_id)` pairs.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_tombstone_holds_by_pairs<S: StoragePort + ?Sized>(
    storage: &mut S,
    pairs: &[(String, String)],
) -> Result<u64, RepoError> {
    if pairs.is_empty() {
        return Ok(0);
    }
    run_in_savepoint(storage, "delete_hold_pairs", |tx| {
        let mut deleted = 0_u64;
        for (doc_id, container_id) in pairs {
            let res = exec_sql(
                tx,
                r#"DELETE FROM "container_document_tombstone_holds"
                   WHERE document_id = ?1 AND container_id = ?2"#,
                vec![
                    SqlValue::Text(doc_id.clone()),
                    SqlValue::Text(container_id.clone()),
                ],
            )?;
            deleted = deleted.saturating_add(res.rows_affected);
        }
        Ok(deleted)
    })
}

/// Prunes tombstone holds in `container_ids` that no longer correspond to a live
/// placement in `document_container_projection` or `document_projection`, and
/// returns the surviving live holds.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn prune_orphaned_holds_and_list_live<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[String],
) -> Result<Vec<ContainerDocumentTombstoneHold>, RepoError> {
    if container_ids.is_empty() {
        return Ok(Vec::new());
    }
    run_in_savepoint(storage, "prune_orphaned_holds", |tx| {
        for chunk in container_ids.chunks(SQLITE_IN_BATCH_SIZE) {
            let placeholders = in_placeholders(1, chunk.len());
            let bindings: Vec<SqlValue> =
                chunk.iter().map(|id| SqlValue::Text(id.clone())).collect();
            let _ = exec_sql(
                tx,
                &format!(
                    r#"DELETE FROM "container_document_tombstone_holds"
                       WHERE container_id IN ({placeholders})
                         AND NOT EXISTS (
                           SELECT 1 FROM "document_container_projection" dcp
                           WHERE dcp.document_id = container_document_tombstone_holds.document_id
                             AND dcp.container_id = container_document_tombstone_holds.container_id
                         )
                         AND NOT EXISTS (
                           SELECT 1 FROM "document_projection" dp
                           WHERE dp.document_id = container_document_tombstone_holds.document_id
                             AND dp.container_id = container_document_tombstone_holds.container_id
                         )"#
                ),
                bindings,
            )?;
        }
        list_tombstone_holds_for_containers(tx, container_ids)
    })
}

/// Persisted row in `container_metadata_revalidations`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerMetadataRevalidation {
    /// Metadata document id (primary key).
    pub document_id: String,
    /// Highest server-advertised update count requiring revalidation.
    pub advertised_update_count: i64,
    /// Monotonic revision token used for CAS settlement.
    pub revision: String,
    /// ISO-8601 timestamp when requested.
    pub requested_at: String,
}

fn parse_meta_reval(row: &SqlRow) -> Result<ContainerMetadataRevalidation, RepoError> {
    let table = "container_metadata_revalidations";
    Ok(ContainerMetadataRevalidation {
        document_id: req_text(row, table, "document_id")?,
        advertised_update_count: req_i64(row, table, "advertised_update_count")?,
        revision: req_text(row, table, "revision")?,
        requested_at: req_text(row, table, "requested_at")?,
    })
}

/// Upserts a `container_metadata_revalidations` request, keeping
/// `MAX(stored.advertised_update_count, candidate)` so a lagging replica never
/// lowers revalidation debt.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] or [`RepoError::Storage`].
pub fn request_container_metadata_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    entry: &ContainerMetadataRevalidation,
) -> Result<(), RepoError> {
    if entry.document_id.is_empty()
        || entry.revision.is_empty()
        || entry.advertised_update_count < 0
    {
        return Err(RepoError::invalid_input(
            "invalid container metadata revalidation entry",
        ));
    }
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "container_metadata_revalidations"
             (document_id, advertised_update_count, revision, requested_at)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (document_id) DO UPDATE SET
             advertised_update_count = MAX(
               container_metadata_revalidations.advertised_update_count,
               excluded.advertised_update_count
             ),
             revision = excluded.revision,
             requested_at = excluded.requested_at"#,
        vec![
            SqlValue::Text(entry.document_id.clone()),
            SqlValue::Integer(entry.advertised_update_count),
            SqlValue::Text(entry.revision.clone()),
            SqlValue::Text(entry.requested_at.clone()),
        ],
    )?;
    Ok(())
}

/// Deletes revalidations of metadata documents that no container names any more.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn forget_unheld_container_metadata_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<u64, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "container_metadata_revalidations"
           WHERE NOT EXISTS (
             SELECT 1 FROM "containers" c
             WHERE c.metadata_document_id = container_metadata_revalidations.document_id
           )"#,
        Vec::new(),
    )?;
    Ok(res.rows_affected)
}

/// Reads the pending revalidation of one metadata document, if any.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_container_metadata_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Option<ContainerMetadataRevalidation>, RepoError> {
    let sql = r#"SELECT document_id, advertised_update_count, revision, requested_at
                 FROM "container_metadata_revalidations" WHERE document_id = ?1"#;
    let res = exec_sql(storage, sql, vec![SqlValue::Text(document_id.to_owned())])?;
    res.rows.first().map(parse_meta_reval).transpose()
}

/// Lists all pending `container_metadata_revalidations`, ordered by `document_id ASC`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_container_metadata_revalidations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<ContainerMetadataRevalidation>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT document_id, advertised_update_count, revision, requested_at
           FROM "container_metadata_revalidations"
           ORDER BY document_id ASC"#,
        Vec::new(),
    )?;
    res.rows.iter().map(parse_meta_reval).collect()
}

/// CAS-settles a `container_metadata_revalidations` row matching `expected_revision`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn settle_container_metadata_revalidation<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
    expected_revision: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "container_metadata_revalidations"
           WHERE document_id = ?1 AND revision = ?2"#,
        vec![
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(expected_revision.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}
