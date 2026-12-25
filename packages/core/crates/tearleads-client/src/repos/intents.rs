//! Repository for `local_intents`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

pub use super::local_sync_notices::{
    LocalSyncNoticeRecord, MAX_LOCAL_SYNC_NOTICES, delete_local_sync_notice,
    list_local_sync_notices, record_local_sync_notice,
};
use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_i64, req_text};

/// `local_intents.hold_kind` marker for a parked placement reconciled to a server head.
pub const PLACEMENT_RECONCILED_HOLD_KIND: &str = "placement_reconciled";
/// `local_intents.intent_type` of a `container.create` that a restore took from a backup.
pub const RESTORED_CREATE_TYPE: &str = "container.create.restored";
/// `local_intents.hold_kind` marker for a move cancelled by the user until verified.
pub const CANCELLED_HOLD_KIND: &str = "cancelled";
/// `local_intents.hold_kind` marker for a refused folder move woken for one retry.
pub const WOKEN_REFUSED_MOVE_HOLD_KIND: &str = "woken_refused_move";

/// Closed lane identifiers for `local_intents`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LocalIntentLane {
    /// `container.create` lane.
    ContainerCreate,
    /// `container.move` lane.
    ContainerMove,
    /// `document.placement` lane.
    DocumentPlacement,
}

impl LocalIntentLane {
    /// Canonical SQL lane string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ContainerCreate => "container.create",
            Self::ContainerMove => "container.move",
            Self::DocumentPlacement => "document.placement",
        }
    }

    /// Parses canonical SQL lane string.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "container.create" => Some(Self::ContainerCreate),
            "container.move" => Some(Self::ContainerMove),
            "document.placement" => Some(Self::DocumentPlacement),
            _ => None,
        }
    }
}

/// Closed sync status values for `local_intents`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LocalIntentSyncStatus {
    /// Queued for sync replay.
    Pending,
    /// Accepted remotely and awaiting final settlement/reconciliation.
    Synced,
    /// Held/blocked by a structural conflict or policy refusal.
    Blocked,
    /// Permanently denied by server authorization.
    Denied,
    /// Target container or parent became unavailable remotely.
    Unavailable,
}

impl LocalIntentSyncStatus {
    /// Canonical SQL `sync_status` string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Synced => "synced",
            Self::Blocked => "blocked",
            Self::Denied => "denied",
            Self::Unavailable => "unavailable",
        }
    }

    /// Parses canonical SQL `sync_status` string.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "synced" => Some(Self::Synced),
            "blocked" => Some(Self::Blocked),
            "denied" => Some(Self::Denied),
            "unavailable" => Some(Self::Unavailable),
            _ => None,
        }
    }
}

/// Closed hold state for `local_intents` (`hold_kind` + `hold_since` pair).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalIntentHold {
    /// No hold active (`hold_kind` and `hold_since` are both `NULL`).
    None,
    /// Held with both `kind` (`awaiting_parent_listing`, `slot_taken`,
    /// `path_too_deep`, `placement_reconciled`, `cancelled`) and ISO-8601 `since`.
    Held {
        /// Hold reason kind.
        kind: String,
        /// ISO-8601 timestamp when the hold began.
        since: String,
    },
}

/// Durable local outbox row in `local_intents`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalIntentRecord {
    /// Revision token and primary key (replaced on each coalesce/repair).
    pub id: String,
    /// Outbox lane (`container.create`, `container.move`, `document.placement`).
    pub lane: LocalIntentLane,
    /// Intent type (`container.create`, `container.create.restored`, `container.move`,
    /// `document.move`, `document.link`).
    pub intent_type: String,
    /// Subject id (container id or server document id); unique per `lane`.
    pub subject_id: String,
    /// Local document id for placement intents.
    pub local_id: Option<String>,
    /// Target container id.
    pub target_container_id: String,
    /// Optional source container id.
    pub source_container_id: Option<String>,
    /// Whether placement replaces all linked containers.
    pub replace_linked_containers: bool,
    /// Accepted remote container id (create lane).
    pub remote_container_id: Option<String>,
    /// Accepted remote metadata document id (create lane).
    pub remote_metadata_document_id: Option<String>,
    /// Accepted remote metadata access state hash (create lane).
    pub remote_metadata_access_state_hash: Option<String>,
    /// Closed lane sync status.
    pub sync_status: LocalIntentSyncStatus,
    /// Closed hold state (`hold_kind` + `hold_since`).
    pub hold: LocalIntentHold,
    /// Closed `SyncRefusalCode` when failed.
    pub failure_code: Option<String>,
    /// Diagnostic replay error message.
    pub last_error: Option<String>,
    /// Last replay attempt timestamp.
    pub last_attempted_at: Option<String>,
    /// FIFO creation timestamp.
    pub created_at: String,
    /// Last mutation timestamp (checked with `id` during CAS settlement).
    pub updated_at: String,
}

pub(super) fn decode_local_intent(row: &SqlRow) -> Result<LocalIntentRecord, RepoError> {
    let raw_lane = req_text(row, "local_intents", "lane")?;
    let lane = LocalIntentLane::parse(&raw_lane).ok_or_else(|| RepoError::CorruptRow {
        table: "local_intents",
        column: "lane",
        detail: format!("unknown lane {raw_lane}"),
    })?;
    let raw_status = req_text(row, "local_intents", "sync_status")?;
    let sync_status =
        LocalIntentSyncStatus::parse(&raw_status).ok_or_else(|| RepoError::CorruptRow {
            table: "local_intents",
            column: "sync_status",
            detail: format!("unknown sync_status {raw_status}"),
        })?;
    let hold = match (
        opt_text(row, "local_intents", "hold_kind")?,
        opt_text(row, "local_intents", "hold_since")?,
    ) {
        (None, None) => LocalIntentHold::None,
        (Some(kind), Some(since)) => LocalIntentHold::Held { kind, since },
        (kind, since) => {
            return Err(RepoError::CorruptRow {
                table: "local_intents",
                column: "hold_kind",
                detail: format!(
                    "partial hold state: kind={} since={}",
                    kind.is_some(),
                    since.is_some()
                ),
            });
        }
    };
    let mut r = super::RowReader::new(row, "local_intents");
    let rec = LocalIntentRecord {
        id: r.req_text("id"),
        lane,
        intent_type: r.req_text("intent_type"),
        subject_id: r.req_text("subject_id"),
        local_id: r.opt_text("local_id"),
        target_container_id: r.req_text("target_container_id"),
        source_container_id: r.opt_text("source_container_id"),
        replace_linked_containers: r.req_bool("replace_linked_containers"),
        remote_container_id: r.opt_text("remote_container_id"),
        remote_metadata_document_id: r.opt_text("remote_metadata_document_id"),
        remote_metadata_access_state_hash: r.opt_text("remote_metadata_access_state_hash"),
        sync_status,
        hold,
        failure_code: r.opt_text("failure_code"),
        last_error: r.opt_text("last_error"),
        last_attempted_at: r.opt_text("last_attempted_at"),
        created_at: r.req_text("created_at"),
        updated_at: r.req_text("updated_at"),
    };
    r.finish(rec)
}

pub(super) const SELECT_INTENT_COLS: &str = "id, lane, intent_type, subject_id, local_id, \
    target_container_id, source_container_id, replace_linked_containers, \
    remote_container_id, remote_metadata_document_id, remote_metadata_access_state_hash, \
    sync_status, hold_kind, hold_since, failure_code, last_error, last_attempted_at, \
    created_at, updated_at";

/// Upserts a `local_intents` row coalescing on `(lane, subject_id)` and
/// replacing the `id` revision token in place while preserving original
/// `created_at` FIFO ordering.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn upsert_local_intent<S: StoragePort + ?Sized>(
    storage: &mut S,
    intent: &LocalIntentRecord,
) -> Result<(), RepoError> {
    let (hold_kind, hold_since) = match &intent.hold {
        LocalIntentHold::None => (None, None),
        LocalIntentHold::Held { kind, since } => (Some(kind.as_str()), Some(since.as_str())),
    };
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "local_intents" (
             id, lane, intent_type, subject_id, local_id, target_container_id,
             source_container_id, replace_linked_containers, remote_container_id,
             remote_metadata_document_id, remote_metadata_access_state_hash,
             sync_status, hold_kind, hold_since, failure_code, last_error,
             last_attempted_at, created_at, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
           ON CONFLICT (lane, subject_id) DO UPDATE SET
             id = excluded.id,
             intent_type = excluded.intent_type,
             local_id = excluded.local_id,
             target_container_id = excluded.target_container_id,
             source_container_id = excluded.source_container_id,
             replace_linked_containers = excluded.replace_linked_containers,
             remote_container_id = excluded.remote_container_id,
             remote_metadata_document_id = excluded.remote_metadata_document_id,
             remote_metadata_access_state_hash = excluded.remote_metadata_access_state_hash,
             sync_status = excluded.sync_status,
             hold_kind = excluded.hold_kind,
             hold_since = excluded.hold_since,
             failure_code = excluded.failure_code,
             last_error = excluded.last_error,
             last_attempted_at = excluded.last_attempted_at,
             updated_at = excluded.updated_at"#,
        vec![
            SqlValue::Text(intent.id.clone()),
            SqlValue::Text(intent.lane.as_str().to_owned()),
            SqlValue::Text(intent.intent_type.clone()),
            SqlValue::Text(intent.subject_id.clone()),
            opt_text_bind(intent.local_id.as_deref()),
            SqlValue::Text(intent.target_container_id.clone()),
            opt_text_bind(intent.source_container_id.as_deref()),
            SqlValue::Integer(i64::from(intent.replace_linked_containers)),
            opt_text_bind(intent.remote_container_id.as_deref()),
            opt_text_bind(intent.remote_metadata_document_id.as_deref()),
            opt_text_bind(intent.remote_metadata_access_state_hash.as_deref()),
            SqlValue::Text(intent.sync_status.as_str().to_owned()),
            opt_text_bind(hold_kind),
            opt_text_bind(hold_since),
            opt_text_bind(intent.failure_code.as_deref()),
            opt_text_bind(intent.last_error.as_deref()),
            opt_text_bind(intent.last_attempted_at.as_deref()),
            SqlValue::Text(intent.created_at.clone()),
            SqlValue::Text(intent.updated_at.clone()),
        ],
    )?;
    Ok(())
}

fn query_intent_rows<S: StoragePort + ?Sized>(
    storage: &mut S,
    where_clause: &str,
    limit: usize,
) -> Result<Vec<SqlRow>, RepoError> {
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        r#"SELECT {SELECT_INTENT_COLS} FROM "local_intents" {where_clause} ORDER BY created_at ASC, id ASC LIMIT ?1"#
    );
    Ok(exec_sql(storage, &sql, vec![SqlValue::Integer(lim)])?.rows)
}

/// Lists the rows in `local_intents` as [`list_all_local_intents`] does, without those that
/// cannot be read.
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn list_readable_local_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let rows = query_intent_rows(storage, "", usize::MAX)?;
    let read = rows.iter().filter_map(|row| decode_local_intent(row).ok());
    Ok(read.collect())
}

/// Lists all rows in `local_intents` in FIFO `created_at ASC, id ASC` order.
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_all_local_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
    limit: usize,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let rows = query_intent_rows(storage, "", limit)?;
    rows.iter().map(decode_local_intent).collect()
}

/// Lists unsynced (`sync_status <> 'synced'`) `local_intents` in FIFO order. `only` is a JSON
/// array of local and server IDs: it leaves out the intents about anything else.
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_unsynced_local_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
    limit: usize,
    only: Option<&str>,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let limit = i64::try_from(limit).unwrap_or(i64::MAX);
    let sql = format!(
        "WITH only_these AS (SELECT value FROM json_each(?2))
         SELECT {SELECT_INTENT_COLS} FROM local_intents WHERE sync_status <> 'synced'
         AND (?2 IS NULL OR local_id IN only_these OR subject_id IN only_these)
         ORDER BY created_at ASC, id ASC LIMIT ?1"
    );
    let found = exec_sql(
        storage,
        &sql,
        vec![SqlValue::Integer(limit), opt_text_bind(only)],
    )?;
    found.rows.iter().map(decode_local_intent).collect()
}

/// Lists intents for `(lane, sync_status)` in FIFO `created_at` order.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_local_intents_by_lane_status<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    sync_status: LocalIntentSyncStatus,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    list_local_intents_by_lane_status_bounded(storage, lane, sync_status, usize::MAX)
}

/// Lists up to `limit` intents for `(lane, sync_status)` in FIFO `created_at` order.
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_local_intents_by_lane_status_bounded<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    sync_status: LocalIntentSyncStatus,
    limit: usize,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_INTENT_COLS} FROM "local_intents"
               WHERE lane = ?1 AND sync_status = ?2
               ORDER BY created_at ASC, id ASC LIMIT ?3"#
        ),
        vec![
            SqlValue::Text(lane.as_str().to_owned()),
            SqlValue::Text(sync_status.as_str().to_owned()),
            SqlValue::Integer(i64::try_from(limit).unwrap_or(i64::MAX)),
        ],
    )?;
    res.rows.iter().map(decode_local_intent).collect()
}

/// Settles (deletes) an intent only when both its revision `id` and `updated_at`
/// match, preventing a stale replay acknowledgement from clearing a newer
/// coalesced edit. Returns `true` when settled.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn settle_local_intent_cas<S: StoragePort + ?Sized>(
    storage: &mut S,
    expected_id: &str,
    expected_updated_at: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "local_intents" WHERE id = ?1 AND updated_at = ?2"#,
        vec![
            SqlValue::Text(expected_id.to_owned()),
            SqlValue::Text(expected_updated_at.to_owned()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Counts replayable (`sync_status = 'pending'`) `local_intents` rows
/// referencing `local_id` (or optional `server_doc_id`).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn count_document_local_intents<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    server_doc_id: Option<&str>,
) -> Result<u64, RepoError> {
    let res = if let Some(sid) = server_doc_id.filter(|sid| *sid != local_id) {
        exec_sql(
            storage,
            r#"SELECT COUNT(*) AS cnt FROM "local_intents"
               WHERE sync_status = 'pending'
                 AND (local_id = ?1 OR subject_id = ?1 OR subject_id = ?2)"#,
            vec![
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(sid.to_owned()),
            ],
        )?
    } else {
        exec_sql(
            storage,
            r#"SELECT COUNT(*) AS cnt FROM "local_intents"
               WHERE sync_status = 'pending'
                 AND (local_id = ?1 OR subject_id = ?1)"#,
            vec![SqlValue::Text(local_id.to_owned())],
        )?
    };
    let count = res
        .rows
        .first()
        .map_or(Ok(0_i64), |row| req_i64(row, "local_intents", "cnt"))?;
    Ok(u64::try_from(count).unwrap_or(0))
}
