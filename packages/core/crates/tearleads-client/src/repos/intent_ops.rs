//! CAS settlement, error/hold diagnostics, move abandonment, and blocked-create
//! discard repositories for `local_intents`.

use crate::ports::{SqlValue, StoragePort};

use super::container_hierarchy::{set_container_parent, validate_container_reparent};
pub use super::intent_cancel_ops::{
    ParkCancelledMoveForParentCas, park_cancelled_container_move_for_parent_cas,
};
pub use super::intent_create_ops::{
    AdoptionPlacementInput, SettleContainerCreateInput, new_container_move_intent,
    reset_local_intent_to_pending_cas, settle_container_create_intent_cas,
    settle_quarantined_container_create_cas, wake_hydrated_container_creates_in_tx,
    wake_hydrated_parked_container_creates_on_startup,
};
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
    /// True only when the user chose `previous_parent_id`, advancing typed places.
    pub user_chose_place: bool,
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

pub(super) fn cas_intent_binds(
    lane: LocalIntentLane,
    subject_id: &str,
    expected_id: &str,
    expected_updated_at: &str,
) -> Vec<SqlValue> {
    vec![
        SqlValue::Text(lane.as_str().to_owned()),
        SqlValue::Text(subject_id.to_owned()),
        SqlValue::Text(expected_id.to_owned()),
        SqlValue::Text(expected_updated_at.to_owned()),
    ]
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
            cas_intent_binds(lane, subject_id, expected_id, expected_updated_at),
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
    let mut binds = cas_intent_binds(lane, subject_id, expected_id, expected_updated_at);
    binds.extend([
        opt_text_bind(hold_kind),
        opt_text_bind(hold_since),
        SqlValue::Text(now_iso.to_owned()),
    ]);
    let res = exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET hold_kind = ?5,
               hold_since = ?6,
               last_attempted_at = ?7,
               updated_at = ?7
           WHERE lane = ?1 AND subject_id = ?2 AND id = ?3 AND updated_at = ?4"#,
        binds,
    )?;
    Ok(res.rows_affected > 0)
}

pub(super) fn exec_sql_text3<S: StoragePort + ?Sized>(
    tx: &mut S,
    sql: &str,
    p1: &str,
    p2: &str,
    p3: &str,
) -> Result<u64, RepoError> {
    Ok(exec_sql(
        tx,
        sql,
        vec![
            SqlValue::Text(p1.to_owned()),
            SqlValue::Text(p2.to_owned()),
            SqlValue::Text(p3.to_owned()),
        ],
    )?
    .rows_affected)
}

/// Resets replayable `Denied` intents parked for `two_factor_required` back to
/// `Pending` when a fresh session is installed or the user triggers manual
/// Retry. Reconciled `document.placement` intents (`placement_reconciled`, whose
/// link targets have already been cleared) stay parked.
///
/// A folder move keeps its refusal, which marks it as woken: its replay fetches
/// both folders again and looks for a newer move. Other intents lose theirs.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn wake_two_factor_denied_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
    now_iso: &str,
) -> Result<u64, RepoError> {
    Ok(exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET sync_status = 'pending',
               failure_code = CASE WHEN lane = 'container.move' AND COALESCE(hold_kind, '') <> ?3 THEN failure_code END,
               last_error = CASE WHEN lane = 'container.move' AND COALESCE(hold_kind, '') <> ?3 THEN last_error END,
               hold_kind = CASE WHEN lane = 'container.move' AND COALESCE(hold_kind, '') <> ?3 THEN ?4 ELSE hold_kind END,
               hold_since = CASE WHEN lane = 'container.move' AND COALESCE(hold_kind, '') <> ?3 THEN ?1 ELSE hold_since END,
               updated_at = ?1
           WHERE sync_status = 'denied'
             AND failure_code = 'two_factor_required'
             AND COALESCE(hold_kind, '') <> ?2"#,
        vec![
            SqlValue::Text(now_iso.to_owned()),
            SqlValue::Text(super::intents::PLACEMENT_RECONCILED_HOLD_KIND.to_owned()),
            SqlValue::Text(super::intents::CANCELLED_HOLD_KIND.to_owned()),
            SqlValue::Text(super::intents::WOKEN_REFUSED_MOVE_HOLD_KIND.to_owned()),
        ],
    )?
    .rows_affected)
}

/// Retargets an unsynced `container.create` intent for `container_id` to
/// `target_parent_id` inside an active transaction, keeping its desired parent
/// aligned when a later `container.move` cancels back to a restored parent.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn retarget_unsynced_container_create_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    target_parent_id: &str,
    now_iso: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql_text3(
        tx,
        r#"UPDATE "local_intents"
           SET target_container_id = ?2, updated_at = ?3
           WHERE lane = 'container.create'
             AND subject_id = ?1
             AND sync_status <> 'synced'"#,
        container_id,
        target_parent_id,
        now_iso,
    )?;
    Ok(())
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
        let rows_affected = if let (Some(eid), Some(eupd)) =
            (input.expected_id, input.expected_updated_at)
        {
            exec_sql_text3(
                tx,
                r#"DELETE FROM "local_intents"
                   WHERE lane = 'container.move' AND subject_id = ?1 AND id = ?2 AND updated_at = ?3"#,
                input.container_id,
                eid,
                eupd,
            )?
        } else {
            exec_sql(
                tx,
                r#"DELETE FROM "local_intents" WHERE lane = 'container.move' AND subject_id = ?1"#,
                vec![SqlValue::Text(input.container_id.to_owned())],
            )?
            .rows_affected
        };
        if rows_affected == 0 {
            return Ok(false);
        }
        set_container_parent(
            tx,
            input.container_id,
            input.previous_parent_id,
            input.now_iso,
        )?;
        retarget_unsynced_container_create_in_tx(
            tx,
            input.container_id,
            input.previous_parent_id,
            input.now_iso,
        )?;
        if let Some(notice) = input.notice {
            record_local_sync_notice(tx, notice)?;
        }
        if input.user_chose_place {
            super::typed_places::choose_folder_place(tx, input.container_id)?;
        }
        Ok(true)
    })
}

fn ensure_blocked_create_unreferenced<S: StoragePort + ?Sized>(
    tx: &mut S,
    container_id: &str,
    allow_own_move: bool,
) -> Result<(), RepoError> {
    let intent_check = if allow_own_move {
        r#"SELECT 1 FROM "local_intents"
           WHERE sync_status <> 'synced'
             AND NOT (lane IN ('container.create', 'container.move') AND subject_id = ?1)
             AND (subject_id = ?1 OR target_container_id = ?1 OR (lane <> 'container.create' AND source_container_id = ?1))
           UNION ALL SELECT 1 FROM "document_intent_link_targets" WHERE container_id = ?1
           LIMIT 1"#
    } else {
        r#"SELECT 1 FROM "local_intents"
           WHERE sync_status <> 'synced'
             AND NOT (lane = 'container.create' AND subject_id = ?1)
             AND (subject_id = ?1 OR target_container_id = ?1 OR (lane <> 'container.create' AND source_container_id = ?1))
           UNION ALL SELECT 1 FROM "document_intent_link_targets" WHERE container_id = ?1
           LIMIT 1"#
    };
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
        (intent_check, "is referenced by other local intents"),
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

/// Discards an uncommitted, blocked/held/errored local-only container create,
/// refusing when it has child folders, placed documents, or other intents.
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
        let Some(intent) = get_local_intent(tx, LocalIntentLane::ContainerCreate, container_id)?
        else {
            return Err(RepoError::InvalidInput(format!(
                "container '{container_id}' has no container.create intent to discard"
            )));
        };
        let is_foreign_create = intent.failure_code.as_deref() == Some("foreign_container_create");
        if !is_foreign_create
            && (opt_text(row, "containers", "server_created_at")?.is_some()
                || opt_text(row, "containers", "metadata_document_id")?.is_some())
        {
            return Err(RepoError::InvalidInput(format!(
                "cannot discard synced container '{container_id}'"
            )));
        }
        let is_blocked_or_held = !matches!(intent.sync_status, LocalIntentSyncStatus::Pending)
            || matches!(intent.hold, LocalIntentHold::Held { ref kind, .. } if kind != "awaiting_parent_listing")
            || intent.failure_code.is_some()
            || intent.last_error.is_some()
            || super::typed_places::has_held_place(tx, "container-metadata", container_id, "")?;
        if !is_blocked_or_held {
            return Err(RepoError::InvalidInput(format!(
                "container '{container_id}' create intent is not blocked or errored"
            )));
        }
        ensure_blocked_create_unreferenced(tx, container_id, is_foreign_create)?;
        let delete_intents_sql = if is_foreign_create {
            r#"DELETE FROM "local_intents" WHERE lane IN ('container.create', 'container.move') AND subject_id = ?1"#
        } else {
            r#"DELETE FROM "local_intents" WHERE lane = 'container.create' AND subject_id = ?1"#
        };
        for sql in [
            r#"DELETE FROM "document_history_updates" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            r#"DELETE FROM "document_history_checkpoints" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            r#"DELETE FROM "document_typed_places" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            r#"DELETE FROM "documents" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
            delete_intents_sql,
            r#"DELETE FROM "containers" WHERE id = ?1"#,
        ] {
            let _ = exec_sql(tx, sql, vec![SqlValue::Text(container_id.to_owned())])?;
        }
        let _ = delete_container_search_entry(tx, container_id)?;
        Ok(true)
    })
}
