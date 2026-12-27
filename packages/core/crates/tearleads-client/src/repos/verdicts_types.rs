//! Types and cursor-transition state machine for document sync verdicts
//! (`document_void_updates`, `document_sync_progress`, and
//! `document_peer_preemptions`).

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_i64_bind, opt_text_bind};

/// Maximum process lifetimes that may fail an update with a Loro runtime
/// trap/OOM before it becomes a final void (`MAX_LORO_RUNTIME_ATTEMPTS`).
pub const MAX_LORO_RUNTIME_ATTEMPTS: i64 = 3;

/// Stage at which a served document update can be judged void.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentVoidStage {
    /// AES-256-GCM decrypt failed under the writer-committed content key.
    Decrypt,
    /// Decrypted plaintext failed its keyed HMAC-SHA256 `plaintextHash`.
    PlaintextIntegrity,
    /// Decrypted Loro blob metadata disagreed with signed update bounds.
    LoroMetadata,
    /// Loro import rejected the update (reused op ID or unresolved deps).
    LoroImport,
    /// Loro runtime failure (becomes final at [`MAX_LORO_RUNTIME_ATTEMPTS`]).
    LoroRuntime,
}

impl DocumentVoidStage {
    /// Canonical SQL stage string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Decrypt => "decrypt",
            Self::PlaintextIntegrity => "plaintext_integrity",
            Self::LoroMetadata => "loro_metadata",
            Self::LoroImport => "loro_import",
            Self::LoroRuntime => "loro_runtime",
        }
    }

    /// Parses canonical SQL stage string.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "decrypt" => Some(Self::Decrypt),
            "plaintext_integrity" => Some(Self::PlaintextIntegrity),
            "loro_metadata" => Some(Self::LoroMetadata),
            "loro_import" => Some(Self::LoroImport),
            "loro_runtime" => Some(Self::LoroRuntime),
            _ => None,
        }
    }

    /// Returns `true` if the stage is decided by the Loro import judge.
    #[must_use]
    pub const fn is_import_judge_stage(self) -> bool {
        matches!(
            self,
            Self::LoroMetadata | Self::LoroImport | Self::LoroRuntime
        )
    }
}

/// Void verdict entry recorded for one served document update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentVoidVerdict {
    /// Server update ID.
    pub update_id: String,
    /// Void stage.
    pub stage: DocumentVoidStage,
    /// Human-readable diagnostic message.
    pub message: String,
    /// For `LoroRuntime`, lifetime attempt count (`None` preserves existing).
    pub attempts: Option<i64>,
}

/// Recorded void row returned from `document_void_updates`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordedDocumentVoid {
    /// Server update ID.
    pub update_id: String,
    /// Void stage.
    pub stage: DocumentVoidStage,
    /// Attempt count when `stage == LoroRuntime`.
    pub attempts: Option<i64>,
}

impl RecordedDocumentVoid {
    /// Returns `true` when this void is final (never retried under the same judge).
    #[must_use]
    pub fn is_final(&self) -> bool {
        self.stage != DocumentVoidStage::LoroRuntime
            || self.attempts.unwrap_or(0) >= MAX_LORO_RUNTIME_ATTEMPTS
    }
}

/// Peer-ID preemption notice recorded when another writer reused this device's peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentPeerPreemption {
    /// Update ID that reused this device's operation IDs.
    pub update_id: String,
    /// Preempted decimal Loro peer ID.
    pub peer_id: String,
    /// Writer user ID, if known.
    pub writer_user_id: Option<String>,
    /// Writer signing key fingerprint, if known.
    pub author_fingerprint: Option<String>,
}

/// Stored row from `document_sync_progress`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentSyncProgress {
    /// Local document scope `app_kind`.
    pub app_kind: String,
    /// Local document scope `local_id`.
    pub local_id: String,
    /// Server document ID this cursor describes.
    pub document_id: String,
    /// Upper-bound update ID processed by the last completed pull.
    pub through_update_id: Option<String>,
    /// Update count through `through_update_id`.
    pub through_update_count: Option<i64>,
    /// Frontier version vector covered when `through_update_id` was recorded.
    pub through_version: Option<String>,
    /// Judge identifier that reached `through_update_id`.
    pub judge: Option<String>,
    /// Judge identifier of an in-progress multi-page pull.
    pub pull_judge: Option<String>,
    /// Cursor sent on the first page of an in-progress multi-page pull.
    pub pull_sent_cursor: Option<String>,
    /// True while this device owes a raw-frontier check for restore-lost own ops.
    pub reconcile_lost_ops: bool,
}

/// Closed page-position state for one pulled sync page (`VoidUpdateProgress.tla`).
///
/// Using an explicit closed enum prevents invalid flag combinations such as
/// `held && last`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PullPageKind {
    /// Complete single-page pull (starts and finishes the pull on this page).
    Single,
    /// First page of a multi-page pull (`hasMore == true`).
    First,
    /// Intermediate page of a multi-page pull (`!first && hasMore`).
    Middle,
    /// Final page of a multi-page pull (`!first && !hasMore`).
    Last,
    /// Page held back by an unsettled runtime failure or scratch deferral.
    Held,
}

/// Where a recorded sync page sits in its pull (`PullPagePosition`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullPagePosition {
    /// Closed page position within the pull sequence.
    pub kind: PullPageKind,
    /// Processed cursor carried in this page's request, if any.
    pub sent_cursor: Option<String>,
    /// Total updates counted through `through_update_id`.
    pub through_update_count: i64,
    /// Upper-bound update ID named by `pullPage.throughUpdateId`.
    pub through_update_id: Option<String>,
}

/// Input to [`super::verdicts::record_document_sync_verdicts`].
#[derive(Debug, Clone)]
pub struct DocumentSyncVerdictInput<'a> {
    /// Local document `app_kind`.
    pub app_kind: &'a str,
    /// Local document `local_id`.
    pub local_id: &'a str,
    /// Server document ID.
    pub document_id: &'a str,
    /// Running judge identifier.
    pub judge: &'a str,
    /// Current ISO-8601 timestamp.
    pub now_iso: &'a str,
    /// Accepted update IDs (any prior void row for these is removed).
    pub accepted_update_ids: &'a [String],
    /// Newly or previously voided updates on this page.
    pub voids: &'a [DocumentVoidVerdict],
    /// Peer preemptions noticed on this page.
    pub preemptions: &'a [DocumentPeerPreemption],
    /// Pull-page position for processed-cursor advancement (`None` leaves cursor untouched).
    pub pull_page: Option<&'a PullPagePosition>,
}

/// Outcome returned by [`super::verdicts::record_document_sync_verdicts`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DocumentSyncVerdictOutcome {
    /// Update IDs first recorded as void by this call.
    pub newly_voided_update_ids: Vec<String>,
    /// Update IDs first recorded as peer-preempting by this call.
    pub newly_preempted_update_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PullPremise {
    pub(super) judge: String,
    pub(super) sent_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum CursorTransition {
    Unchanged,
    Pulling(PullPremise),
    Abandoned,
    Advanced {
        drops_other_judges: bool,
        through: Option<(String, i64, String)>,
    },
}

pub(super) fn compute_cursor_transition(
    judge: &str,
    page: Option<&PullPagePosition>,
    recorded_frontier: &str,
    stored_premise: Option<PullPremise>,
) -> CursorTransition {
    let Some(page) = page else {
        return CursorTransition::Unchanged;
    };
    let make_advanced = || CursorTransition::Advanced {
        drops_other_judges: page.sent_cursor.is_none(),
        through: page.through_update_id.as_ref().map(|uid| {
            (
                uid.clone(),
                page.through_update_count,
                recorded_frontier.to_owned(),
            )
        }),
    };
    match page.kind {
        PullPageKind::Held => CursorTransition::Abandoned,
        PullPageKind::Single => make_advanced(),
        PullPageKind::First => CursorTransition::Pulling(PullPremise {
            judge: judge.to_owned(),
            sent_cursor: page.sent_cursor.clone(),
        }),
        PullPageKind::Middle => {
            if stored_premise.is_some_and(|p| p.judge == judge && p.sent_cursor == page.sent_cursor)
            {
                CursorTransition::Unchanged
            } else {
                CursorTransition::Abandoned
            }
        }
        PullPageKind::Last => {
            if stored_premise.is_some_and(|p| p.judge == judge && p.sent_cursor == page.sent_cursor)
            {
                make_advanced()
            } else {
                CursorTransition::Abandoned
            }
        }
    }
}

pub(super) fn apply_advanced_transition<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &DocumentSyncVerdictInput<'_>,
    drops_other_judges: bool,
    through: Option<(String, i64, String)>,
) -> Result<(), RepoError> {
    if drops_other_judges {
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "document_void_updates"
               WHERE app_kind = ?1 AND local_id = ?2 AND judge <> ?3"#,
            vec![
                SqlValue::Text(input.app_kind.to_owned()),
                SqlValue::Text(input.local_id.to_owned()),
                SqlValue::Text(input.judge.to_owned()),
            ],
        )?;
    }
    let (uid, count, ver, judge_val) = match through {
        Some((u, c, v)) => (Some(u), Some(c), Some(v), Some(input.judge)),
        None => (None, None, None, None),
    };
    let _ = exec_sql(
        tx,
        r#"INSERT INTO "document_sync_progress" (
             app_kind, local_id, document_id, through_update_id,
             through_update_count, through_version, judge,
             pull_judge, pull_sent_cursor
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL)
           ON CONFLICT (app_kind, local_id) DO UPDATE SET
             through_update_id = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN COALESCE(excluded.through_update_id, document_sync_progress.through_update_id) ELSE excluded.through_update_id END,
             through_update_count = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN COALESCE(excluded.through_update_count, document_sync_progress.through_update_count) ELSE excluded.through_update_count END,
             through_version = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN COALESCE(excluded.through_version, document_sync_progress.through_version) ELSE excluded.through_version END,
             judge = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN COALESCE(excluded.judge, document_sync_progress.judge) ELSE excluded.judge END,
             document_id = excluded.document_id,
             pull_judge = NULL,
             pull_sent_cursor = NULL,
             reconcile_lost_ops = CASE WHEN document_sync_progress.document_id = excluded.document_id THEN document_sync_progress.reconcile_lost_ops ELSE 0 END"#,
        vec![
            SqlValue::Text(input.app_kind.to_owned()),
            SqlValue::Text(input.local_id.to_owned()),
            SqlValue::Text(input.document_id.to_owned()),
            opt_text_bind(uid.as_deref()),
            opt_i64_bind(count),
            opt_text_bind(ver.as_deref()),
            opt_text_bind(judge_val),
        ],
    )?;
    Ok(())
}

/// Durably sets or clears `document_sync_progress.reconcile_lost_ops` for
/// `(app_kind, local_id)` when bound to `document_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn set_document_reconcile_lost_ops<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    owed: bool,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "document_sync_progress" (
             app_kind, local_id, document_id, reconcile_lost_ops
           ) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (app_kind, local_id) DO UPDATE SET
             reconcile_lost_ops = CASE
               WHEN document_sync_progress.document_id = excluded.document_id
               THEN excluded.reconcile_lost_ops
               ELSE document_sync_progress.reconcile_lost_ops
             END"#,
        vec![
            SqlValue::Text(app_kind.to_owned()),
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Integer(i64::from(owed)),
        ],
    )?;
    Ok(())
}
