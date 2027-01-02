//! Moves of folders and notes that fail for a reason of their own. Such a move keeps that
//! reason, so that the app shows it and offers to cancel the move. It is tried again, but
//! lets other changes go first.

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::PortError;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::intent_ops::{RecordIntentErrorCas, record_local_intent_error_cas};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_engine::blobs::BlobError;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::classify_sync_error;

use crate::WasmEngineState;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync::intents::sync_intent_lanes::{INTENT_REPLAY_SLICES, ReplayWorkItem};
use crate::sync::intents::sync_intent_select::ReplayFollowup;
use crate::sync::sync_effects::IntentReplayOpState;
use crate::sync::sync_runtime::{AdoptionRetry, WasmSyncRuntime};

/// Whether other changes would fail as well, so that the whole queue waits.
fn stops_everything(err: &SyncError) -> bool {
    match err {
        SyncError::AmbiguousPreparationOutcome(inner) => stops_everything(inner),
        SyncError::HttpStatus(http)
            if matches!(http.status, 401 | 408 | 429 | 500..=599) =>
        {
            true
        }
        SyncError::TwoFactorRequired(_)
        | SyncError::AccountDeleted(_)
        | SyncError::AccountSuspended(_)
        | SyncError::SessionActorChanged(_)
        // An answer that is too large is `PortError::Io` and fails again in the same way.
        | SyncError::Port(
            PortError::Network(_)
                | PortError::Unavailable(_)
                | PortError::Busy(_)
                | PortError::StorageFull(_),
        )
        | SyncError::Blob(BlobError::StorageFull(_))
        | SyncError::Repo(
            RepoError::Storage(_)
            | RepoError::Schema(_)
            | RepoError::SavepointRollbackFailed(_),
        ) => true,
        _ => false,
    }
}

/// What the app says about the move. `None` if the next try usually succeeds, as long as
/// it does not last.
fn reason_of_refusal(err: &SyncError, lasts: bool) -> Option<SyncRefusalCode> {
    match err {
        SyncError::ContainerKekRepairInaccessible { .. }
        | SyncError::ContainerKekTargetUnreachable { .. } => {
            Some(SyncRefusalCode::AncestorRepairInaccessible)
        }
        // What the server would refuse with a 403.
        SyncError::ContainerAuthorAccess(_) => Some(SyncRefusalCode::MoveAccessDenied),
        SyncError::PreparationExhausted(_)
        | SyncError::RecipientBehind(_)
        | SyncError::ContainerKekRepairRequired { .. }
        | SyncError::ContainerKeyringOverrideStale
            if !lasts =>
        {
            None
        }
        _ => Some(classify_sync_error(err).unwrap_or(SyncRefusalCode::ServerRejected)),
    }
}

/// Key under which a refused move's backoff is kept: one slot per `(lane, subject_id)`,
/// tagged with the active `intent.id` so a replaced move overwrites the old entry and
/// retries immediately.
fn move_retry_key(lane: LocalIntentLane, subject_id: &str) -> String {
    let prefix = match lane {
        LocalIntentLane::ContainerMove => "m",
        LocalIntentLane::DocumentPlacement => "p",
        LocalIntentLane::ContainerCreate => "c",
    };
    format!("{prefix}:{subject_id}")
}

pub(crate) fn clear_refused_move_for_state(
    state: &mut WasmEngineState,
    lane: LocalIntentLane,
    subject_id: &str,
) {
    if let Some(sync) = state.sync.as_mut() {
        sync.clear_refused_move_retry(lane, subject_id);
    }
}

/// Entries that a selection passes over for now, because their last try was refused.
pub(crate) struct RefusedBefore {
    now_ms: u64,
    pub(crate) next_retry_at: Option<u64>,
    /// The first one whose pause is over. It goes after all that were not refused.
    pub(crate) due_again: Option<LocalIntentRecord>,
    /// The one whose last try failed the longest ago, as others could have too, and when.
    pub(crate) failed_first: Option<(u64, ReplayWorkItem)>,
}

impl RefusedBefore {
    pub(crate) const fn at(now_ms: u64) -> Self {
        Self {
            now_ms,
            next_retry_at: None,
            due_again: None,
            failed_first: None,
        }
    }

    pub(crate) fn is_next_failed(&self, failed_at_ms: u64) -> bool {
        let first = self.failed_first.as_ref();
        first.is_none_or(|(first_ms, _)| failed_at_ms < *first_ms)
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
        let asked_ms = err.asked_pause_ms();
        // Pauses that the server asked for say nothing until they are as long as others.
        let scheduler = self.engine.scheduler();
        let lasts = self.refused_retry(intent).is_some_and(|retry| {
            scheduler.pause_ms(retry.attempts.into(), asked_ms) >= scheduler.backoff_bounds().0
        });
        let reason = reason_of_refusal(err, lasts);
        let now_ms = host.now_ms();
        let mut still_active = true;
        if let Some(reason) = reason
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
            match record_local_intent_error_cas(&mut HostStoragePort::new(host), &refusal) {
                Ok(true) => effects.push(HostEffect::InvalidateSlices {
                    slice_keys: INTENT_REPLAY_SLICES.map(str::to_owned).to_vec(),
                }),
                Ok(false) => still_active = false,
                Err(_) => return false,
            }
        }
        if asked_ms.is_some() && reason.is_none() {
            self.failed_tries.note(&op.work, now_ms, err);
            effects.push(HostEffect::InvalidateSlices {
                slice_keys: vec!["sync-queues".to_owned()],
            });
        } else {
            self.failed_tries.forget(&op.work);
        }
        if still_active {
            let _ = self.record_refused_move_retry(intent, now_ms, asked_ms);
        }
        self.finish_intent_replay_lane(host, op, ReplayFollowup::Normal, effects);
        true
    }

    fn refused_retry(&self, intent: &LocalIntentRecord) -> Option<AdoptionRetry> {
        match intent.lane {
            LocalIntentLane::ContainerCreate => {
                self.adoption_retry_state.get(&intent.subject_id).copied()
            }
            LocalIntentLane::ContainerMove | LocalIntentLane::DocumentPlacement => {
                let key = move_retry_key(intent.lane, &intent.subject_id);
                self.refused_move_retry_state
                    .get(&key)
                    .filter(|(id, _)| id == &intent.id)
                    .map(|(_, retry)| *retry)
            }
        }
    }

    pub(crate) fn record_refused_move_retry(
        &mut self,
        intent: &LocalIntentRecord,
        now_ms: u64,
        asked_ms: Option<u64>,
    ) -> u64 {
        let retry = self.next_retry(self.refused_retry(intent), now_ms, asked_ms);
        self.refused_move_retry_state.insert(
            move_retry_key(intent.lane, &intent.subject_id),
            (intent.id.clone(), retry),
        );
        retry.retry_at_ms
    }

    fn next_retry(
        &self,
        last: Option<AdoptionRetry>,
        now_ms: u64,
        asked_ms: Option<u64>,
    ) -> AdoptionRetry {
        let attempts = last.map_or(0, |retry| retry.attempts);
        let pause_ms = self.engine.scheduler().pause_ms(attempts.into(), asked_ms);
        AdoptionRetry {
            attempts: attempts.saturating_add(1),
            retry_at_ms: now_ms.saturating_add(pause_ms),
        }
    }

    pub(crate) fn clear_refused_move_retry(&mut self, lane: LocalIntentLane, subject_id: &str) {
        self.refused_move_retry_state
            .remove(&move_retry_key(lane, subject_id));
    }

    /// Returns `intent` if it has not failed before, and else keeps it in `later`.
    ///
    /// One that was refused once and now fails like others could takes its turn among those.
    /// Its pause is over and stays so, which would put it before them every time.
    pub(crate) fn unless_refused_before(
        &self,
        intent: LocalIntentRecord,
        later: &mut RefusedBefore,
    ) -> Option<LocalIntentRecord> {
        let refused_until_ms = self.refused_retry(&intent).map(|retry| retry.retry_at_ms);
        if let Some(retry_at_ms) = refused_until_ms.filter(|until_ms| later.now_ms < *until_ms) {
            let next = later.next_retry_at.unwrap_or(retry_at_ms);
            later.next_retry_at = Some(next.min(retry_at_ms));
        } else if let Some(failed) = self.failed_tries.of_intent(&intent.id) {
            if later.is_next_failed(failed.failed_at_ms) {
                let work = ReplayWorkItem::Intent(Box::new(intent));
                later.failed_first = Some((failed.failed_at_ms, work));
            }
        } else if refused_until_ms.is_none() {
            return Some(intent);
        } else if later.due_again.is_none() {
            later.due_again = Some(intent);
        }
        None
    }

    pub(crate) fn forget_refused_try(&mut self, intent: &LocalIntentRecord) {
        match intent.lane {
            LocalIntentLane::ContainerCreate => self.clear_adoption_retry_for(&intent.subject_id),
            LocalIntentLane::ContainerMove | LocalIntentLane::DocumentPlacement => {
                self.clear_refused_move_retry(intent.lane, &intent.subject_id);
            }
        }
    }

    /// Clears every waiting time, and says whether anything was waiting.
    pub(crate) fn clear_adoption_retry_backoff(&mut self) -> bool {
        let had_adoption = !std::mem::take(&mut self.adoption_retry_state).is_empty();
        let had_moves = !std::mem::take(&mut self.refused_move_retry_state).is_empty();
        had_adoption || had_moves
    }

    pub(crate) fn adoption_retry_until_ms(&self, subject_id: &str) -> Option<u64> {
        self.adoption_retry_state
            .get(subject_id)
            .map(|r| r.retry_at_ms)
    }

    pub(crate) fn record_adoption_retry_backoff(&mut self, subject_id: &str, now_ms: u64) -> u64 {
        let last = self.adoption_retry_state.get(subject_id).copied();
        let retry = self.next_retry(last, now_ms, None);
        self.adoption_retry_state
            .insert(subject_id.to_owned(), retry);
        retry.retry_at_ms
    }

    pub(crate) fn defer_adoption_retry_until(&mut self, subject_id: &str, min_retry_at_ms: u64) {
        if let Some(entry) = self.adoption_retry_state.get_mut(subject_id) {
            entry.retry_at_ms = entry.retry_at_ms.max(min_retry_at_ms);
        }
    }

    pub(crate) fn earliest_adoption_retry_after(&self) -> Option<u64> {
        self.adoption_retry_state
            .values()
            .map(|r| r.retry_at_ms)
            .min()
    }

    pub(crate) fn clear_adoption_retry_for(&mut self, subject_id: &str) {
        self.adoption_retry_state.remove(subject_id);
    }

    pub(crate) fn defer_or_schedule_refused_adoption(
        &mut self,
        next: Option<&ReplayWorkItem>,
        now_ms: u64,
    ) -> bool {
        let min_retry = now_ms.saturating_add(self.engine.scheduler().backoff_bounds().0);
        if let Some(work) = next {
            let Some(next_id) = self.adoption_retry_subject_id(work) else {
                return false;
            };
            self.defer_adoption_retry_until(&next_id, min_retry);
        }
        let wakeup = self
            .earliest_adoption_retry_after()
            .unwrap_or(min_retry)
            .max(min_retry);
        self.engine.request_local_intents_replay_after(wakeup);
        true
    }

    pub(crate) fn adoption_retry_subject_id(&self, work: &ReplayWorkItem) -> Option<String> {
        match work {
            ReplayWorkItem::Intent(i)
                if i.lane == LocalIntentLane::ContainerCreate
                    && self.adoption_retry_state.contains_key(&i.subject_id) =>
            {
                Some(i.subject_id.clone())
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn http(status: u16) -> SyncError {
        SyncError::http_status(status, None, "no".to_owned(), None, None)
    }

    #[test]
    fn only_what_nothing_gets_past_stops_everything() {
        let port = |err: fn(String) -> PortError| SyncError::Port(err("no".to_owned()));
        for err in [
            port(PortError::Network),
            port(PortError::Busy),
            port(PortError::StorageFull),
            SyncError::Blob(tearleads_engine::blobs::BlobError::StorageFull(
                "no".to_owned(),
            )),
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

    #[test]
    fn move_retry_state_is_isolated_from_adoption_backoff_and_prunes_on_replace_or_cancel() {
        use tearleads_client::repos::intents::LocalIntentHold;
        use tearleads_engine::sync::coordinator::SyncEngineConfig;

        let mut rt = WasmSyncRuntime::new(SyncEngineConfig {
            api_origin: "https://api.example".to_owned(),
            app_kind: "documents".to_owned(),
            user_id: "user-1".to_owned(),
            device_id: "dev-1".to_owned(),
        });
        let first = LocalIntentRecord {
            id: "intent-1".to_owned(),
            lane: LocalIntentLane::ContainerMove,
            subject_id: "folder-1".to_owned(),
            intent_type: "container.move".to_owned(),
            local_id: None,
            source_container_id: None,
            target_container_id: "target-a".to_owned(),
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Pending,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            hold: LocalIntentHold::None,
            created_at: "2026-04-01T00:00:00.000Z".to_owned(),
            updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
        };
        let _ = rt.record_refused_move_retry(&first, 1_000, None);
        assert_eq!(rt.earliest_adoption_retry_after(), None);

        // An adoption retry backoff is never clamped by a past/earlier move retry.
        let _ = rt.record_adoption_retry_backoff("create-1", 10_000);
        let adoption_retry = rt.record_adoption_retry_backoff("create-1", 12_000);
        assert_eq!(rt.earliest_adoption_retry_after(), Some(adoption_retry));

        // Replacing the move with a new intent id is tried at once and overwrites cleanly.
        let mut replaced = first.clone();
        replaced.id = "intent-2".to_owned();
        let mut later = RefusedBefore::at(1_500);
        assert!(rt.unless_refused_before(first, &mut later).is_none());
        assert!(
            rt.unless_refused_before(replaced.clone(), &mut later)
                .is_some()
        );
        let _ = rt.record_refused_move_retry(&replaced, 2_000, None);
        assert_eq!(rt.refused_move_retry_state.len(), 1);

        // Cancelling removes the move retry entry completely.
        rt.clear_refused_move_retry(LocalIntentLane::ContainerMove, "folder-1");
        assert!(rt.refused_move_retry_state.is_empty());
    }
}
