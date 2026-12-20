//! Moves of folders and notes that fail for a reason of their own. Such a move keeps that
//! reason, so that the app shows it and offers to cancel the move. It is tried again, but
//! lets other changes go first.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::intent_ops::{RecordIntentErrorCas, record_local_intent_error_cas};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::classify_sync_error;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync_effects::IntentReplayOpState;
use crate::sync_intent_lanes::{INTENT_REPLAY_SLICES, ReplayWorkItem};
use crate::sync_intent_select::ReplayFollowup;
use crate::sync_runtime::WasmSyncRuntime;

/// Whether other changes would fail as well, so that the whole queue waits.
fn stops_everything(err: &SyncError) -> bool {
    match err {
        SyncError::AmbiguousPreparationOutcome(inner) => stops_everything(inner),
        SyncError::HttpStatus {
            status: 401 | 408 | 429 | 500..=599,
            ..
        }
        | SyncError::TwoFactorRequired { .. }
        | SyncError::AccountSuspended(_)
        | SyncError::SessionActorChanged { .. }
        // An answer that is too large is `PortError::Io` and fails again in the same way.
        | SyncError::Port(
            PortError::Network(_) | PortError::Unavailable(_) | PortError::Busy(_),
        )
        | SyncError::Repo(
            RepoError::Storage(_)
            | RepoError::Schema(_)
            | RepoError::SavepointRollbackFailed { .. },
        ) => true,
        _ => false,
    }
}

/// What the app says about the move. `None` if the next try usually succeeds, as long as
/// there was none yet.
fn reason_of_refusal(err: &SyncError, was_refused_before: bool) -> Option<SyncRefusalCode> {
    match err {
        SyncError::ContainerKekRepairInaccessible { .. }
        | SyncError::ContainerKekTargetUnreachable { .. } => {
            Some(SyncRefusalCode::AncestorRepairInaccessible)
        }
        // What the server would refuse with a 403.
        SyncError::ContainerAuthorAccess(_) => Some(SyncRefusalCode::MoveAccessDenied),
        SyncError::PreparationExhausted { .. }
        | SyncError::RecipientBehind(_)
        | SyncError::ContainerKekRepairRequired { .. }
        | SyncError::ContainerKeyringOverrideStale
            if !was_refused_before =>
        {
            None
        }
        _ => Some(classify_sync_error(err).unwrap_or(SyncRefusalCode::ServerRejected)),
    }
}

/// What the pause of an entry is stored under. A new move of the same folder or note is
/// a new entry, so it is tried at once.
fn pause_key(intent: &LocalIntentRecord) -> &str {
    match intent.lane {
        LocalIntentLane::ContainerCreate => &intent.subject_id,
        LocalIntentLane::ContainerMove | LocalIntentLane::DocumentPlacement => &intent.id,
    }
}

/// Entries that a selection passes over for now, because their last try was refused.
pub(crate) struct RefusedBefore {
    now_ms: u64,
    pub(crate) next_retry_at: Option<u64>,
    /// The first one whose pause is over. It goes after all that were not refused.
    pub(crate) due_again: Option<LocalIntentRecord>,
}

impl RefusedBefore {
    pub(crate) const fn at(now_ms: u64) -> Self {
        Self {
            now_ms,
            next_retry_at: None,
            due_again: None,
        }
    }
}

impl WasmSyncRuntime {
    /// Stores why the move is refused and goes on with the next change. Returns `false`
    /// if `err` is not about this move, so that the whole lane waits for its next try.
    pub(crate) fn put_refused_move_aside<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &IntentReplayOpState,
        err: &SyncError,
        effects: &mut Vec<HostEffect>,
    ) -> bool {
        let ReplayWorkItem::Intent(intent) = &op.work else {
            return false;
        };
        if intent.lane == LocalIntentLane::ContainerCreate || stops_everything(err) {
            return false;
        }
        let was_refused_before = self.adoption_retry_until_ms(pause_key(intent)).is_some();
        if let Some(reason) = reason_of_refusal(err, was_refused_before)
            && intent.failure_code.as_deref() != Some(reason.as_str())
        {
            let refusal = RecordIntentErrorCas {
                lane: intent.lane,
                subject_id: &intent.subject_id,
                expected_id: &intent.id,
                expected_updated_at: &intent.updated_at,
                sync_status: LocalIntentSyncStatus::Pending,
                failure_code: Some(reason.as_str()),
                last_error: &err.to_string(),
                hold: None,
                now_iso: &op.now_iso,
            };
            if record_local_intent_error_cas(&mut HostStoragePort::new(host), &refusal).is_err() {
                return false;
            }
            effects.push(HostEffect::InvalidateSlices {
                slice_keys: INTENT_REPLAY_SLICES.map(str::to_owned).to_vec(),
            });
        }
        let _ = self.record_adoption_retry_backoff(pause_key(intent), host.now_ms());
        self.finish_intent_replay_lane(host, op, ReplayFollowup::Normal);
        true
    }

    /// Returns `intent` if it was not refused before, and else keeps it in `later`.
    pub(crate) fn unless_refused_before(
        &self,
        intent: LocalIntentRecord,
        later: &mut RefusedBefore,
    ) -> Option<LocalIntentRecord> {
        let Some(retry_at_ms) = self.adoption_retry_until_ms(pause_key(&intent)) else {
            return Some(intent);
        };
        if later.now_ms < retry_at_ms {
            let next = later.next_retry_at.unwrap_or(retry_at_ms);
            later.next_retry_at = Some(next.min(retry_at_ms));
        } else if later.due_again.is_none() {
            later.due_again = Some(intent);
        }
        None
    }

    pub(crate) fn forget_refused_try(&mut self, intent: &LocalIntentRecord) {
        self.clear_adoption_retry_for(pause_key(intent));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http(status: u16) -> SyncError {
        SyncError::HttpStatus {
            status,
            code: None,
            message: "no".to_owned(),
            retry_after_ms: None,
            body: None,
        }
    }

    #[test]
    fn only_what_nothing_gets_past_stops_everything() {
        let port = |err: fn(String) -> PortError| SyncError::Port(err("no".to_owned()));
        for err in [
            port(PortError::Network),
            port(PortError::Busy),
            http(401),
            http(429),
            http(503),
            SyncError::AmbiguousPreparationOutcome(Box::new(http(503))),
            SyncError::AccountSuspended("account".to_owned()),
            SyncError::Repo(RepoError::Storage(PortError::Io("disk".to_owned()))),
        ] {
            assert!(stops_everything(&err), "{err}");
        }
        for err in [
            port(PortError::Io),
            http(409),
            http(413),
            SyncError::ContainerKeyringOverrideStale,
            SyncError::Protocol("no state".to_owned()),
            SyncError::Repo(RepoError::Conflict("changed".to_owned())),
        ] {
            assert!(!stops_everything(&err), "{err}");
        }
    }

    #[test]
    fn every_refusal_of_one_move_has_a_reason_at_the_second_try_at_the_latest() {
        let folder = || "folder".to_owned();
        let rejected = Some(SyncRefusalCode::ServerRejected);
        let key_from_others = Some(SyncRefusalCode::AncestorRepairInaccessible);
        for (err, first, again) in [
            (
                SyncError::ContainerKekTargetUnreachable {
                    container_id: folder(),
                },
                key_from_others,
                key_from_others,
            ),
            (
                SyncError::ContainerAuthorAccess("read".to_owned()),
                Some(SyncRefusalCode::MoveAccessDenied),
                Some(SyncRefusalCode::MoveAccessDenied),
            ),
            (http(413), rejected, rejected),
            (
                SyncError::Port(PortError::Io("too large".to_owned())),
                rejected,
                rejected,
            ),
            (
                SyncError::ContainerKekRepairRequired {
                    container_id: folder(),
                },
                None,
                rejected,
            ),
            (SyncError::ContainerKeyringOverrideStale, None, rejected),
        ] {
            assert_eq!(reason_of_refusal(&err, false), first, "{err}");
            assert_eq!(reason_of_refusal(&err, true), again, "{err}");
        }
    }
}
