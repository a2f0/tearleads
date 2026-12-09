//! Repositories for `local_intents` and `local_sync_notices`.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_bool, req_text, run_in_savepoint};

/// Maximum `local_sync_notices` rows retained locally.
pub const MAX_LOCAL_SYNC_NOTICES: usize = 200;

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

/// Durable local outbox row in `local_intents`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalIntentRecord {
    /// Revision token and primary key (replaced on each coalesce/repair).
    pub id: String,
    /// Outbox lane (`container.create`, `container.move`, `document.placement`).
    pub lane: LocalIntentLane,
    /// Intent type (`container.create`, `container.move`, `document.move`, `document.link`).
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
    /// Lane-specific sync status (`pending`, `synced`, `blocked`, `denied`, `unavailable`).
    pub sync_status: String,
    /// Optional typed hold kind (`awaiting_parent_listing`, `slot_taken`, `path_too_deep`).
    pub hold_kind: Option<String>,
    /// Optional ISO-8601 hold timestamp.
    pub hold_since: Option<String>,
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

fn decode_local_intent(row: &SqlRow) -> Result<LocalIntentRecord, RepoError> {
    let raw_lane = req_text(row, "local_intents", "lane")?;
    let lane = LocalIntentLane::parse(&raw_lane).ok_or_else(|| RepoError::CorruptRow {
        table: "local_intents",
        column: "lane",
        detail: format!("unknown lane {raw_lane}"),
    })?;
    Ok(LocalIntentRecord {
        id: req_text(row, "local_intents", "id")?,
        lane,
        intent_type: req_text(row, "local_intents", "intent_type")?,
        subject_id: req_text(row, "local_intents", "subject_id")?,
        local_id: opt_text(row, "local_intents", "local_id")?,
        target_container_id: req_text(row, "local_intents", "target_container_id")?,
        source_container_id: opt_text(row, "local_intents", "source_container_id")?,
        replace_linked_containers: req_bool(row, "local_intents", "replace_linked_containers")?,
        remote_container_id: opt_text(row, "local_intents", "remote_container_id")?,
        remote_metadata_document_id: opt_text(row, "local_intents", "remote_metadata_document_id")?,
        remote_metadata_access_state_hash: opt_text(
            row,
            "local_intents",
            "remote_metadata_access_state_hash",
        )?,
        sync_status: req_text(row, "local_intents", "sync_status")?,
        hold_kind: opt_text(row, "local_intents", "hold_kind")?,
        hold_since: opt_text(row, "local_intents", "hold_since")?,
        failure_code: opt_text(row, "local_intents", "failure_code")?,
        last_error: opt_text(row, "local_intents", "last_error")?,
        last_attempted_at: opt_text(row, "local_intents", "last_attempted_at")?,
        created_at: req_text(row, "local_intents", "created_at")?,
        updated_at: req_text(row, "local_intents", "updated_at")?,
    })
}

const SELECT_INTENT_COLS: &str = "id, lane, intent_type, subject_id, local_id, \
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
            SqlValue::Text(intent.sync_status.clone()),
            opt_text_bind(intent.hold_kind.as_deref()),
            opt_text_bind(intent.hold_since.as_deref()),
            opt_text_bind(intent.failure_code.as_deref()),
            opt_text_bind(intent.last_error.as_deref()),
            opt_text_bind(intent.last_attempted_at.as_deref()),
            SqlValue::Text(intent.created_at.clone()),
            SqlValue::Text(intent.updated_at.clone()),
        ],
    )?;
    Ok(())
}

/// Lists intents for `(lane, sync_status)` in FIFO `created_at` order.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_local_intents_by_lane_status<S: StoragePort + ?Sized>(
    storage: &mut S,
    lane: LocalIntentLane,
    sync_status: &str,
) -> Result<Vec<LocalIntentRecord>, RepoError> {
    let res = exec_sql(
        storage,
        &format!(
            r#"SELECT {SELECT_INTENT_COLS} FROM "local_intents"
               WHERE lane = ?1 AND sync_status = ?2
               ORDER BY created_at ASC, id ASC"#
        ),
        vec![
            SqlValue::Text(lane.as_str().to_owned()),
            SqlValue::Text(sync_status.to_owned()),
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

/// Device-local sync notice row in `local_sync_notices`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSyncNoticeRecord {
    /// Notice id.
    pub id: String,
    /// Notice kind (`container_move_reverted`, etc.).
    pub kind: String,
    /// Optional organization id attribution.
    pub organization_id: Option<String>,
    /// Affected object id.
    pub object_id: String,
    /// Closed `SyncRefusalCode`.
    pub refusal_code: String,
    /// User-facing diagnostic message.
    pub message: String,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
}

/// Inserts a `local_sync_notices` row and prunes overflow beyond
/// [`MAX_LOCAL_SYNC_NOTICES`] (`200`) atomically inside a savepoint.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn record_local_sync_notice<S: StoragePort + ?Sized>(
    storage: &mut S,
    notice: &LocalSyncNoticeRecord,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "record_sync_notice", |tx| {
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "local_sync_notices"
                 (id, kind, organization_id, object_id, refusal_code, message, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"#,
            vec![
                SqlValue::Text(notice.id.clone()),
                SqlValue::Text(notice.kind.clone()),
                opt_text_bind(notice.organization_id.as_deref()),
                SqlValue::Text(notice.object_id.clone()),
                SqlValue::Text(notice.refusal_code.clone()),
                SqlValue::Text(notice.message.clone()),
                SqlValue::Text(notice.created_at.clone()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "local_sync_notices"
               WHERE id IN (
                 SELECT id FROM "local_sync_notices"
                 ORDER BY created_at DESC, id DESC
                 LIMIT -1 OFFSET ?1
               )"#,
            vec![SqlValue::Integer(
                i64::try_from(MAX_LOCAL_SYNC_NOTICES).unwrap_or(200),
            )],
        )?;
        Ok(())
    })
}

/// Lists all `local_sync_notices` newest-first.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_local_sync_notices<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<LocalSyncNoticeRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT id, kind, organization_id, object_id, refusal_code, message, created_at
           FROM "local_sync_notices"
           ORDER BY created_at DESC, id DESC"#,
        Vec::new(),
    )?;
    res.rows
        .iter()
        .map(|row| {
            Ok(LocalSyncNoticeRecord {
                id: req_text(row, "local_sync_notices", "id")?,
                kind: req_text(row, "local_sync_notices", "kind")?,
                organization_id: opt_text(row, "local_sync_notices", "organization_id")?,
                object_id: req_text(row, "local_sync_notices", "object_id")?,
                refusal_code: req_text(row, "local_sync_notices", "refusal_code")?,
                message: req_text(row, "local_sync_notices", "message")?,
                created_at: req_text(row, "local_sync_notices", "created_at")?,
            })
        })
        .collect()
}
