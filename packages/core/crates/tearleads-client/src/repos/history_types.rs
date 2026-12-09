//! Closed record types and SQL encoders/decoders for `document_history_checkpoints`
//! and `document_history_updates`.

use crate::ports::SqlRow;

use super::{RepoError, opt_text, req_i64, req_text};

/// Durable full-history checkpoint row in `document_history_checkpoints`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryCheckpoint {
    /// Document scope `app_kind`.
    pub app_kind: String,
    /// Document scope `local_id`.
    pub local_id: String,
    /// Base64 Loro full-history snapshot (or container metadata updates blob).
    pub snapshot: String,
    /// Base64 encoded Loro version vector covered by `snapshot`.
    pub end_version_vector: String,
    /// CAS revision token replaced on every write.
    pub revision: String,
    /// ISO-8601 timestamp when written.
    pub updated_at: String,
}

/// Origin of a settled (non-queued) replayable tail row in `document_history_updates`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettledTailOrigin {
    /// Authored on this device and already settled into the tail.
    Local,
    /// Pulled and decrypted from the server (tail-only; never queued).
    Remote,
}

impl SettledTailOrigin {
    /// Canonical SQL origin string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Remote => "remote",
        }
    }

    /// Parses canonical SQL origin string for a settled tail row.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "local" => Some(Self::Local),
            "remote" => Some(Self::Remote),
            _ => None,
        }
    }
}

/// Optional partial version-vector bounds attached to a queued history update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartialVersionRange {
    /// Start version vector of the partial update slice.
    pub start_version_vector: String,
    /// End version vector of the partial update slice.
    pub end_version_vector: String,
}

/// Closed lifecycle/queue state of a row in `document_history_updates`.
///
/// Makes invalid storage combinations — orphaned `'outbox'` rows missing an
/// `update_id`, queued `'remote'` rows, partial version-vector bounds on a
/// settled tail row, or half-populated partial bounds — unrepresentable in Rust.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HistoryUpdateState {
    /// Settled replayable tail row (`origin` in `'local' | 'remote'`, `update_id IS NULL`).
    SettledTail {
        /// Settled tail origin.
        origin: SettledTailOrigin,
        /// Historical rekey count retained for diagnostics (`>= 0`).
        rekey_count: i64,
    },
    /// Local edit that belongs to both the replayable tail and the outbound
    /// submission queue (`origin = 'local'`, `update_id IS NOT NULL`).
    QueuedLocal {
        /// Non-empty submission id while queued.
        update_id: String,
        /// Optional partial range bounds.
        partial: Option<PartialVersionRange>,
        /// Durable rekey count (`>= 0`).
        rekey_count: i64,
    },
    /// Outbox-only queued update with no tail role (`origin = 'outbox'`,
    /// `update_id IS NOT NULL`; deleted on settlement).
    Outbox {
        /// Non-empty submission id while queued.
        update_id: String,
        /// Optional partial range bounds.
        partial: Option<PartialVersionRange>,
        /// Durable rekey count (`>= 0`).
        rekey_count: i64,
    },
}

/// Update row in `document_history_updates` (tail + outbound write queue).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentHistoryUpdate {
    /// Row id.
    pub id: String,
    /// Document scope `app_kind`.
    pub app_kind: String,
    /// Document scope `local_id`.
    pub local_id: String,
    /// Serialized Loro update payload.
    pub update_data: String,
    /// ISO-8601 insertion timestamp.
    pub created_at: String,
    /// Closed lifecycle/queue state (`SettledTail`, `QueuedLocal`, or `Outbox`).
    pub state: HistoryUpdateState,
}

pub(crate) struct EncodedUpdateState<'a> {
    pub(crate) origin: &'static str,
    pub(crate) update_id: Option<&'a str>,
    pub(crate) partial_start: Option<&'a str>,
    pub(crate) partial_end: Option<&'a str>,
    pub(crate) rekey_count: i64,
}

pub(crate) fn encode_update_state(
    state: &HistoryUpdateState,
) -> Result<EncodedUpdateState<'_>, RepoError> {
    match state {
        HistoryUpdateState::SettledTail {
            origin,
            rekey_count,
        } => {
            if *rekey_count < 0 {
                return Err(RepoError::InvalidInput(
                    "history update rekey_count must be >= 0".to_owned(),
                ));
            }
            Ok(EncodedUpdateState {
                origin: origin.as_str(),
                update_id: None,
                partial_start: None,
                partial_end: None,
                rekey_count: *rekey_count,
            })
        }
        HistoryUpdateState::QueuedLocal {
            update_id,
            partial,
            rekey_count,
        } => {
            if update_id.is_empty() || *rekey_count < 0 {
                return Err(RepoError::InvalidInput(
                    "queued local update requires non-empty update_id and rekey_count >= 0"
                        .to_owned(),
                ));
            }
            Ok(EncodedUpdateState {
                origin: "local",
                update_id: Some(update_id.as_str()),
                partial_start: partial.as_ref().map(|p| p.start_version_vector.as_str()),
                partial_end: partial.as_ref().map(|p| p.end_version_vector.as_str()),
                rekey_count: *rekey_count,
            })
        }
        HistoryUpdateState::Outbox {
            update_id,
            partial,
            rekey_count,
        } => {
            if update_id.is_empty() || *rekey_count < 0 {
                return Err(RepoError::InvalidInput(
                    "outbox update requires non-empty update_id and rekey_count >= 0".to_owned(),
                ));
            }
            Ok(EncodedUpdateState {
                origin: "outbox",
                update_id: Some(update_id.as_str()),
                partial_start: partial.as_ref().map(|p| p.start_version_vector.as_str()),
                partial_end: partial.as_ref().map(|p| p.end_version_vector.as_str()),
                rekey_count: *rekey_count,
            })
        }
    }
}

fn decode_partial_range(row: &SqlRow) -> Result<Option<PartialVersionRange>, RepoError> {
    let start = opt_text(
        row,
        "document_history_updates",
        "partial_start_version_vector",
    )?;
    let end = opt_text(
        row,
        "document_history_updates",
        "partial_end_version_vector",
    )?;
    match (start, end) {
        (None, None) => Ok(None),
        (Some(start_version_vector), Some(end_version_vector)) => Ok(Some(PartialVersionRange {
            start_version_vector,
            end_version_vector,
        })),
        _ => Err(RepoError::CorruptRow {
            table: "document_history_updates",
            column: "partial_start_version_vector",
            detail: "partially populated partial version vector bounds".to_owned(),
        }),
    }
}

pub(crate) fn decode_history_update(row: &SqlRow) -> Result<DocumentHistoryUpdate, RepoError> {
    let raw_origin = req_text(row, "document_history_updates", "origin")?;
    let update_id = opt_text(row, "document_history_updates", "update_id")?;
    let partial = decode_partial_range(row)?;
    let rekey_count = req_i64(row, "document_history_updates", "rekey_count")?;
    if rekey_count < 0 {
        return Err(RepoError::CorruptRow {
            table: "document_history_updates",
            column: "rekey_count",
            detail: format!("negative rekey_count {rekey_count}"),
        });
    }
    let state = match (raw_origin.as_str(), update_id, partial) {
        ("local", None, None) => HistoryUpdateState::SettledTail {
            origin: SettledTailOrigin::Local,
            rekey_count,
        },
        ("remote", None, None) => HistoryUpdateState::SettledTail {
            origin: SettledTailOrigin::Remote,
            rekey_count,
        },
        ("local", Some(uid), partial) if !uid.is_empty() => HistoryUpdateState::QueuedLocal {
            update_id: uid,
            partial,
            rekey_count,
        },
        ("outbox", Some(uid), partial) if !uid.is_empty() => HistoryUpdateState::Outbox {
            update_id: uid,
            partial,
            rekey_count,
        },
        _ => {
            return Err(RepoError::CorruptRow {
                table: "document_history_updates",
                column: "origin",
                detail: format!("invalid origin/queue state for origin {raw_origin:?}"),
            });
        }
    };
    Ok(DocumentHistoryUpdate {
        id: req_text(row, "document_history_updates", "id")?,
        app_kind: req_text(row, "document_history_updates", "app_kind")?,
        local_id: req_text(row, "document_history_updates", "local_id")?,
        update_data: req_text(row, "document_history_updates", "update_data")?,
        created_at: req_text(row, "document_history_updates", "created_at")?,
        state,
    })
}
