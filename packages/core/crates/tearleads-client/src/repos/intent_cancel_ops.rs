//! CAS parking and parent-hydration wake-up helpers for cancelled `container.move`
//! local intents that could not reparent locally yet.

use crate::ports::{SqlValue, StoragePort};

use super::container_hierarchy::validate_container_reparent;
use super::intent_ops::cas_intent_binds;
use super::intents::{CANCELLED_HOLD_KIND, LocalIntentLane, LocalIntentSyncStatus};
use super::{RepoError, exec_sql, req_text};

/// CAS input for parking a cancelled `container.move` intent whose verified
/// server parent cannot be applied locally yet (missing parent or local cycle).
#[derive(Debug)]
pub struct ParkCancelledMoveForParentCas<'a> {
    /// Moving container ID (`subject_id`).
    pub subject_id: &'a str,
    /// Expected intent ID for optimistic CAS.
    pub expected_id: &'a str,
    /// Expected `updated_at` timestamp for optimistic CAS.
    pub expected_updated_at: &'a str,
    /// Verified server parent ID awaiting local hydration or tree catch-up.
    pub server_parent_id: &'a str,
    /// Classified failure code (`missing_local_container`, `container_cycle`, `path_too_deep`).
    pub failure_code: &'a str,
    /// Human-readable error diagnostic.
    pub last_error: &'a str,
    /// ISO-8601 update timestamp.
    pub now_iso: &'a str,
}

/// Parks a cancelled or superseded `container.move` intent as `Blocked` while
/// recording `server_parent_id` in `target_container_id` and ensuring
/// `hold_kind = 'cancelled'` so writes stay held until reparenting succeeds.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn park_cancelled_container_move_for_parent_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &ParkCancelledMoveForParentCas<'_>,
) -> Result<bool, RepoError> {
    let mut binds = cas_intent_binds(
        LocalIntentLane::ContainerMove,
        input.subject_id,
        input.expected_id,
        input.expected_updated_at,
    );
    binds.extend([
        SqlValue::Text(input.server_parent_id.to_owned()),
        SqlValue::Text(input.failure_code.to_owned()),
        SqlValue::Text(input.last_error.to_owned()),
        SqlValue::Text(input.now_iso.to_owned()),
        SqlValue::Text(CANCELLED_HOLD_KIND.to_owned()),
    ]);
    let res = exec_sql(
        storage,
        r#"UPDATE "local_intents"
           SET target_container_id = ?5,
               sync_status = 'blocked',
               hold_kind = ?9,
               hold_since = CASE WHEN hold_kind = ?9 THEN hold_since ELSE ?8 END,
               failure_code = ?6,
               last_error = ?7,
               last_attempted_at = ?8,
               updated_at = ?8
           WHERE lane = ?1 AND subject_id = ?2 AND id = ?3 AND updated_at = ?4"#,
        binds,
    )?;
    Ok(res.rows_affected > 0)
}

/// Wakes blocked cancelled `container.move` intents whose verified server
/// parent (`target_container_id`) now passes [`validate_container_reparent`],
/// resetting `sync_status` to `Pending` while preserving `hold_kind = 'cancelled'`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub(crate) fn wake_blocked_cancelled_container_moves_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    now_iso: &str,
) -> Result<u64, RepoError> {
    let blocked = exec_sql(
        tx,
        r#"SELECT id, subject_id, target_container_id, updated_at
           FROM "local_intents"
           WHERE lane = 'container.move'
             AND sync_status = ?1
             AND hold_kind = ?2
             AND failure_code IN ('missing_local_container', 'container_cycle', 'path_too_deep')"#,
        vec![
            SqlValue::Text(LocalIntentSyncStatus::Blocked.as_str().to_owned()),
            SqlValue::Text(CANCELLED_HOLD_KIND.to_owned()),
        ],
    )?;
    let mut woken = 0_u64;
    for row in &blocked.rows {
        let id = req_text(row, "local_intents", "id")?;
        let subject_id = req_text(row, "local_intents", "subject_id")?;
        let target_parent = req_text(row, "local_intents", "target_container_id")?;
        let updated_at = req_text(row, "local_intents", "updated_at")?;
        match validate_container_reparent(tx, &subject_id, &target_parent) {
            Ok(()) => {
                let mut binds = cas_intent_binds(
                    LocalIntentLane::ContainerMove,
                    &subject_id,
                    &id,
                    &updated_at,
                );
                binds.push(SqlValue::Text(now_iso.to_owned()));
                let res = exec_sql(
                    tx,
                    r#"UPDATE "local_intents"
                       SET sync_status = 'pending',
                           failure_code = NULL,
                           last_error = NULL,
                           updated_at = ?5
                       WHERE lane = ?1 AND subject_id = ?2 AND id = ?3 AND updated_at = ?4"#,
                    binds,
                )?;
                woken = woken.saturating_add(res.rows_affected);
            }
            Err(RepoError::InvalidInput(_)) => {}
            Err(other) => return Err(other),
        }
    }
    Ok(woken)
}
