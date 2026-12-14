//! CAS settlement, error/hold diagnostics, move abandonment, and blocked-create
//! discard repositories for `local_intents`.

use crate::ports::{SqlValue, StoragePort};

use super::container_hierarchy::validate_container_reparent;
use super::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus,
    LocalSyncNoticeRecord, SELECT_INTENT_COLS, decode_local_intent, query_local_intents_bounded,
    record_local_sync_notice,
};
use super::search::delete_container_search_entry;
use super::{RepoError, exec_sql, opt_text, opt_text_bind, run_in_savepoint};

/// Lists unsynced (`sync_status <> 'synced'`) `local_intents` in FIFO order.
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_unsynced_local_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
    limit: usize,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    query_local_intents_bounded(storage, "WHERE sync_status <> 'synced'", limit)
}

/// Parameters for CAS error/refusal recording on one `local_intents` row.
#[derive(Debug, Clone)]
pub struct RecordIntentErrorCas<'a> {
    /// Intent lane.
    pub lane: LocalIntentLane,
    /// Subject id (container id or server document id).
    pub subject_id: &'a str,
    /// Expected intent revision id.
    pub expected_id: &'a str,
    /// Expected `updated_at` timestamp.
    pub expected_updated_at: &'a str,
    /// Target sync status (`Pending`, `Blocked`, `Denied`, `Unavailable`).
    pub sync_status: LocalIntentSyncStatus,
    /// Closed refusal code, if any.
    pub failure_code: Option<&'a str>,
    /// Diagnostic error message.
    pub last_error: &'a str,
    /// Optional hold transition applied atomically in the same CAS UPDATE.
    pub hold: Option<&'a LocalIntentHold>,
    /// ISO-8601 attempt / update timestamp.
    pub now_iso: &'a str,
}

/// Parameters for atomic CAS settlement of a `container.create` intent.
#[derive(Debug, Clone)]
pub struct SettleContainerCreateInput<'a> {
    /// Container id (`subject_id`).
    pub container_id: &'a str,
    /// Expected intent revision id.
    pub expected_id: &'a str,
    /// Expected `updated_at` timestamp.
    pub expected_updated_at: &'a str,
    /// Accepted remote container id.
    pub remote_container_id: &'a str,
    /// Accepted remote metadata document id.
    pub remote_metadata_document_id: &'a str,
    /// Accepted remote metadata access state hash.
    pub remote_metadata_access_state_hash: &'a str,
    /// Server timestamp (`created_at` / `updated_at`).
    pub server_timestamp: &'a str,
    /// Local ISO-8601 settlement timestamp.
    pub now_iso: &'a str,
}

/// Parameters for atomic abandonment of a `container.move` intent.
#[derive(Debug, Clone)]
pub struct AbandonContainerMoveInput<'a> {
    /// Container id (`subject_id`).
    pub container_id: &'a str,
    /// Optional CAS expected revision id (`None` cancels any move intent).
    pub expected_id: Option<&'a str>,
    /// Optional CAS expected `updated_at` (checked when `expected_id` is `Some`).
    pub expected_updated_at: Option<&'a str>,
    /// Previous parent id to restore on `containers.parent_id`.
    pub previous_parent_id: &'a str,
    /// Optional `local_sync_notices` record to persist atomically.
    pub notice: Option<&'a LocalSyncNoticeRecord>,
    /// ISO-8601 local update timestamp.
    pub now_iso: &'a str,
}

/// Fetches a single `local_intents` row by `(lane, subject_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_local_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    subject_id: &str,
) -> Result<Option<LocalIntentRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_INTENT_COLS} FROM "local_intents"
               WHERE lane = ?1 AND subject_id = ?2 LIMIT 1"#
        ),
        vec![
            SqlValue::Text(lane.as_str().to_owned()),
            SqlValue::Text(subject_id.to_owned()),
        ],
    )?;
    res.rows.first().map(decode_local_intent).transpose()
}

/// Deletes a `local_intents` row (and any `document_intent_link_targets`) by `(lane, subject_id)`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_local_intent_by_lane_subject<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    subject_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "delete_local_intent", |tx| {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_intent_link_targets"
               WHERE intent_id IN (
                 SELECT id FROM "local_intents" WHERE lane = ?1 AND subject_id = ?2
               )"#,
            vec![
                SqlValue::Text(lane.as_str().to_owned()),
                SqlValue::Text(subject_id.to_owned()),
            ],
        )?;
        let res = exec_sql(
            tx,
            r#"DELETE FROM "local_intents" WHERE lane = ?1 AND subject_id = ?2"#,
            vec![
                SqlValue::Text(lane.as_str().to_owned()),
                SqlValue::Text(subject_id.to_owned()),
            ],
        )?;
        Ok(res.rows_affected > 0)
    })
}

/// Atomically settles (deletes) one `local_intents` row and its
/// `document_intent_link_targets` only if `(lane, subject_id, id, updated_at)` matches.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_local_intent_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    subject_id: &str,
    expected_id: &str,
    expected_updated_at: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "delete_intent_cas", |tx| {
        let res = exec_sql(
            tx,
            r#"DELETE FROM "local_intents"
               WHERE lane = ?1 AND subject_id = ?2 AND id = ?3 AND updated_at = ?4"#,
            vec![
                SqlValue::Text(lane.as_str().to_owned()),
                SqlValue::Text(subject_id.to_owned()),
                SqlValue::Text(expected_id.to_owned()),
                SqlValue::Text(expected_updated_at.to_owned()),
            ],
        )?;
        if res.rows_affected == 0 {
            return Ok(false);
        }
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_intent_link_targets" WHERE intent_id = ?1"#,
            vec![SqlValue::Text(expected_id.to_owned())],
        )?;
        Ok(true)
    })
}

/// Records replay error diagnostics and status transition on one intent via CAS.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_local_intent_error_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &RecordIntentErrorCas<'_>,
) -> Result<bool, RepoError> {
    let (apply_hold, hold_kind, hold_since) = match input.hold {
        None => (0_i64, None, None),
        Some(LocalIntentHold::None) => (1_i64, None, None),
        Some(LocalIntentHold::Held { kind, since }) => {
            (1_i64, Some(kind.as_str()), Some(since.as_str()))
        }
    };
    let res = exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET sync_status = ?5,
               failure_code = ?6,
               last_error = ?7,
               hold_kind = CASE WHEN ?9 = 1 THEN ?10 ELSE hold_kind END,
               hold_since = CASE WHEN ?9 = 1 THEN ?11 ELSE hold_since END,
               last_attempted_at = ?8,
               updated_at = ?8
           WHERE lane = ?1 AND subject_id = ?2 AND id = ?3 AND updated_at = ?4"#,
        vec![
            SqlValue::Text(input.lane.as_str().to_owned()),
            SqlValue::Text(input.subject_id.to_owned()),
            SqlValue::Text(input.expected_id.to_owned()),
            SqlValue::Text(input.expected_updated_at.to_owned()),
            SqlValue::Text(input.sync_status.as_str().to_owned()),
            opt_text_bind(input.failure_code),
            SqlValue::Text(input.last_error.to_owned()),
            SqlValue::Text(input.now_iso.to_owned()),
            SqlValue::Integer(apply_hold),
            opt_text_bind(hold_kind),
            opt_text_bind(hold_since),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Records or clears a typed hold (`hold_kind`, `hold_since`) on one intent via CAS.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_local_intent_hold_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    subject_id: &str,
    expected_id: &str,
    expected_updated_at: &str,
    hold: &LocalIntentHold,
    now_iso: &str,
) -> Result<bool, RepoError> {
    let (hold_kind, hold_since) = match hold {
        LocalIntentHold::None => (None, None),
        LocalIntentHold::Held { kind, since } => (Some(kind.as_str()), Some(since.as_str())),
    };
    let res = exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET hold_kind = ?5,
               hold_since = ?6,
               last_attempted_at = ?7,
               updated_at = ?7
           WHERE lane = ?1 AND subject_id = ?2 AND id = ?3 AND updated_at = ?4"#,
        vec![
            SqlValue::Text(lane.as_str().to_owned()),
            SqlValue::Text(subject_id.to_owned()),
            SqlValue::Text(expected_id.to_owned()),
            SqlValue::Text(expected_updated_at.to_owned()),
            opt_text_bind(hold_kind),
            opt_text_bind(hold_since),
            SqlValue::Text(now_iso.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Atomically settles a `container.create` intent once accepted/adopted on the
/// server, binding `containers.metadata_document_id`, `containers.server_*`,
/// and the `container-metadata` document row, and unblocking dependent intents.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn settle_container_create_intent_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SettleContainerCreateInput<'_>,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "settle_container_create", |tx| {
        let updated = exec_sql(
            tx,
            r#"UPDATE "local_intents"
               SET sync_status = 'synced',
                   remote_container_id = ?4,
                   remote_metadata_document_id = ?5,
                   remote_metadata_access_state_hash = ?6,
                   hold_kind = NULL,
                   hold_since = NULL,
                   failure_code = NULL,
                   last_error = NULL,
                   last_attempted_at = ?7,
                   updated_at = ?7
               WHERE lane = 'container.create'
                 AND subject_id = ?1
                 AND id = ?2
                 AND updated_at = ?3"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.expected_id.to_owned()),
                SqlValue::Text(input.expected_updated_at.to_owned()),
                SqlValue::Text(input.remote_container_id.to_owned()),
                SqlValue::Text(input.remote_metadata_document_id.to_owned()),
                SqlValue::Text(input.remote_metadata_access_state_hash.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        if updated.rows_affected == 0 {
            return Ok(false);
        }
        let _ = exec_sql(
            tx,
            r#"UPDATE "containers"
               SET metadata_document_id = ?2,
                   server_created_at = COALESCE(server_created_at, ?3),
                   server_updated_at = ?3,
                   local_updated_at = ?4
               WHERE id = ?1"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.remote_metadata_document_id.to_owned()),
                SqlValue::Text(input.server_timestamp.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"UPDATE "documents"
               SET document_id = ?2,
                   access_state_hash = ?3,
                   updated_at = ?4
               WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.remote_metadata_document_id.to_owned()),
                SqlValue::Text(input.remote_metadata_access_state_hash.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        // Unblock dependent child/move/placement intents parked awaiting this parent create.
        let _ = exec_sql(
            tx,
            r#"UPDATE "local_intents"
               SET sync_status = 'pending', updated_at = ?2
               WHERE sync_status = 'blocked'
                 AND failure_code IS NULL
                 AND (
                   target_container_id = ?1
                   OR id IN (
                     SELECT intent_id FROM "document_intent_link_targets" WHERE container_id = ?1
                   )
                 )"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        Ok(true)
    })
}

/// Atomically deletes a `container.move` intent, restores `containers.parent_id`
/// to `previous_parent_id`, and optionally records a `local_sync_notices` entry.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn abandon_container_move_intent_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &AbandonContainerMoveInput<'_>,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "abandon_container_move", |tx| {
        validate_container_reparent(tx, input.container_id, input.previous_parent_id)?;
        let deleted = if let (Some(eid), Some(eupd)) =
            (input.expected_id, input.expected_updated_at)
        {
            exec_sql(
                tx,
                r#"DELETE FROM "local_intents"
                   WHERE lane = 'container.move' AND subject_id = ?1 AND id = ?2 AND updated_at = ?3"#,
                vec![
                    SqlValue::Text(input.container_id.to_owned()),
                    SqlValue::Text(eid.to_owned()),
                    SqlValue::Text(eupd.to_owned()),
                ],
            )?
        } else {
            exec_sql(
                tx,
                r#"DELETE FROM "local_intents" WHERE lane = 'container.move' AND subject_id = ?1"#,
                vec![SqlValue::Text(input.container_id.to_owned())],
            )?
        };
        if deleted.rows_affected == 0 {
            return Ok(false);
        }
        let _ = exec_sql(
            tx,
            r#"UPDATE "containers"
               SET parent_id = ?2, local_updated_at = ?3
               WHERE id = ?1"#,
            vec![
                SqlValue::Text(input.container_id.to_owned()),
                SqlValue::Text(input.previous_parent_id.to_owned()),
                SqlValue::Text(input.now_iso.to_owned()),
            ],
        )?;
        if let Some(notice) = input.notice {
            record_local_sync_notice(tx, notice)?;
        }
        Ok(true)
    })
}

fn ensure_blocked_create_unreferenced<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
) -> Result<(), RepoError> {
    let checks: [(&str, &str); 3] = [
        (
            r#"SELECT 1 FROM "containers" WHERE parent_id = ?1 LIMIT 1"#,
            "has child folders",
        ),
        (
            r#"SELECT 1 FROM "document_projection" WHERE container_id = ?1
               UNION ALL SELECT 1 FROM "document_container_projection" WHERE container_id = ?1
               LIMIT 1"#,
            "contains documents",
        ),
        (
            r#"SELECT 1 FROM "local_intents"
               WHERE NOT (lane = 'container.create' AND subject_id = ?1)
                 AND (subject_id = ?1 OR target_container_id = ?1 OR source_container_id = ?1)
               UNION ALL SELECT 1 FROM "document_intent_link_targets" WHERE container_id = ?1
               LIMIT 1"#,
            "is referenced by other local intents",
        ),
    ];
    for (sql, reason) in checks {
        if !exec_sql(tx, sql, vec![SqlValue::Text(container_id.to_owned())])?
            .rows
            .is_empty()
        {
            return Err(RepoError::InvalidInput(format!(
                "cannot discard container '{container_id}' while it {reason}"
            )));
        }
    }
    Ok(())
}

/// Discards an uncommitted, blocked/held/errored local-only container created on
/// this device (`server_created_at IS NULL`, `metadata_document_id IS NULL`),
/// refusing when the container has any child containers, placed documents, or
/// other intents targeting it.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] on precondition refusal, or [`RepoError::Storage`].
pub fn discard_blocked_local_container_create<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "discard_blocked_create", |tx| {
        let ctr = exec_sql(
            tx,
            r#"SELECT server_created_at, metadata_document_id FROM "containers" WHERE id = ?1 LIMIT 1"#,
            vec![SqlValue::Text(container_id.to_owned())],
        )?;
        let Some(row) = ctr.rows.first() else {
            return Ok(false);
        };
        if opt_text(row, "containers", "server_created_at")?.is_some()
            || opt_text(row, "containers", "metadata_document_id")?.is_some()
        {
            return Err(RepoError::InvalidInput(format!(
                "cannot discard synced container '{container_id}'"
            )));
        }
        let Some(intent) = get_local_intent(tx, LocalIntentLane::ContainerCreate, container_id)?
        else {
            return Err(RepoError::InvalidInput(format!(
                "container '{container_id}' has no container.create intent to discard"
            )));
        };
        let is_discardable_hold = matches!(
            intent.hold,
            LocalIntentHold::Held { ref kind, .. } if kind != "awaiting_parent_listing"
        );
        let is_blocked_or_held = !matches!(intent.sync_status, LocalIntentSyncStatus::Pending)
            || is_discardable_hold
            || intent.failure_code.is_some()
            || intent.last_error.is_some();
        if !is_blocked_or_held {
            return Err(RepoError::InvalidInput(format!(
                "container '{container_id}' create intent is not blocked or errored"
            )));
        }
        ensure_blocked_create_unreferenced(tx, container_id)?;
        for sql in [
            r#"DELETE FROM "document_history_updates" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            r#"DELETE FROM "document_history_checkpoints" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            r#"DELETE FROM "documents" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            r#"DELETE FROM "local_intents" WHERE lane = 'container.create' AND subject_id = ?1"#,
            r#"DELETE FROM "containers" WHERE id = ?1"#,
        ] {
            let _ = exec_sql(tx, sql, vec![SqlValue::Text(container_id.to_owned())])?;
        }
        let _ = delete_container_search_entry(tx, container_id)?;
        Ok(true)
    })
}
