//! How often the engine reads removed folders that a listing has named again.
//!
//! A listing is unsigned, so a server could start a read with each one it sends.
//! Every run that shows no folder therefore doubles the time to the next.

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort, WebSocketPort,
};
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;

use crate::blobs::BlobStorePort;

use super::step_container_restore::{
    ContainerRestorationOutcome, ContainerRestorationStep, RestorationResult,
};
use crate::sync::SyncError;
use crate::sync::coordinator::SyncEngine;
use crate::sync::coordinator_lanes::{DEFAULT_LANE_BACKOFF_MS, MAX_LANE_BACKOFF_MS, SyncLaneKind};
use crate::sync::coordinator_types::{SyncEngineDeps, SyncLaneExecutor};

/// When the next run may start.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(in crate::sync) enum RestorationPace {
    /// At once.
    #[default]
    Free,
    /// After a pause, because the last runs showed nothing.
    Waiting { runs: u32, until_ms: u64 },
}

impl RestorationPace {
    /// The pace after a run that ended at `now_ms`.
    const fn after_run(self, result: RestorationResult, now_ms: u64) -> Self {
        match (result, self) {
            (RestorationResult::Shown, _) => Self::Free,
            // No answer about a folder starts no pause.
            (RestorationResult::Unanswered, _) => self,
            (RestorationResult::TurnedDown, Self::Free) => Self::wait(1, now_ms),
            (RestorationResult::TurnedDown, Self::Waiting { runs, .. }) => {
                Self::wait(runs.saturating_add(1), now_ms)
            }
        }
    }

    const fn wait(runs: u32, now_ms: u64) -> Self {
        let doublings = if runs > 6 { 5 } else { runs - 1 };
        let pause = DEFAULT_LANE_BACKOFF_MS << doublings;
        let pause = if pause > MAX_LANE_BACKOFF_MS {
            MAX_LANE_BACKOFF_MS
        } else {
            pause
        };
        Self::Waiting {
            runs,
            until_ms: now_ms.saturating_add(pause),
        }
    }

    const fn not_before_ms(self) -> u64 {
        match self {
            Self::Free => 0,
            Self::Waiting { until_ms, .. } => until_ms,
        }
    }
}

impl SyncEngine {
    /// Requests a read of every removed folder that a listing has named again, as
    /// soon as the pace allows one.
    pub fn request_container_restorations(&mut self) {
        let not_before_ms = self.restoration_pace.not_before_ms();
        self.scheduler_mut()
            .request_after(SyncLaneKind::ContainerRestorations, not_before_ms);
    }

    /// Whether a run may start now. If not, one is requested for later. Every
    /// way to start the lane ends here, also a reconnect that clears its backoff.
    pub fn may_restore_containers(&mut self, now_ms: u64) -> bool {
        let may_start = self.restoration_pace.not_before_ms() <= now_ms;
        if !may_start {
            self.request_container_restorations();
        }
        may_start
    }

    /// Takes in what a run did, and requests the next if more folders wait.
    pub fn record_container_restorations(
        &mut self,
        outcome: &ContainerRestorationOutcome,
        now_ms: u64,
    ) {
        self.restoration_pace = self.restoration_pace.after_run(outcome.result, now_ms);
        if outcome.more_owed {
            self.request_container_restorations();
        }
    }

    pub(in crate::sync) fn execute_container_restorations<S, H, W, B, C, K, R, E>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        executor: &mut E,
        now_iso: &str,
    ) -> Result<bool, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
        E: SyncLaneExecutor<S, H, B, C, K, R> + ?Sized,
    {
        if !matches!(self.pause_read_state(), OrganizationSyncPauseRead::Read) {
            return Ok(false);
        }
        if !self.may_restore_containers(deps.clock.now_ms()) {
            return Ok(true);
        }
        let mut step = ContainerRestorationStep::new(
            self.paused_organization_ids(),
            Self::next_revalidation_revision(deps.rng)?,
        );
        let mut client = self.http_client(deps.http, deps.clock)?;
        let read = executor.restore_containers(
            deps.storage,
            &mut client,
            deps.crypto,
            deps.rng,
            self.held_citations_mut(),
            &mut step,
            now_iso,
        );
        // A folder shown before the run was cut short still owes its listings.
        let (outcome, cut_short) = match read {
            Ok(outcome) => (outcome, None),
            Err(err) => (step.take_outcome(), Some(err)),
        };
        self.request_listed_followups(&outcome.listed);
        if outcome.listed.woken_create_intents {
            self.request_local_intents_replay();
        }
        for (cid, doc_id) in &outcome.listed.metadata_sync_container_ids {
            self.request_metadata_document_sync(cid.clone(), doc_id.clone());
        }
        for cid in &outcome.listed.hydrated_container_ids {
            self.request_container_crawl(Some(cid.clone()));
        }
        self.declare_interest(deps);
        self.record_container_restorations(&outcome, deps.clock.now_ms());
        match (cut_short, outcome.retry) {
            (Some(err), _) => Err(err),
            (None, Some(why)) => Err(SyncError::RestorationDeferred(why)),
            (None, None) => Ok(!outcome.paused),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::SyncError;
    use crate::sync::coordinator::SyncEngineConfig;

    #[test]
    fn runs_that_show_nothing_come_at_most_once_a_minute() {
        let mut pace = RestorationPace::Free;
        let mut now_ms = 1_000;
        let mut pauses = Vec::new();
        for _ in 0..8 {
            pace = pace.after_run(RestorationResult::TurnedDown, now_ms);
            pauses.push(pace.not_before_ms() - now_ms);
            now_ms = pace.not_before_ms();
        }
        assert_eq!(
            pauses,
            [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]
        );
        // No answer is no reason to wait longer, and a folder shown ends the wait.
        assert_eq!(pace.after_run(RestorationResult::Unanswered, now_ms), pace);
        let after = pace.after_run(RestorationResult::Shown, now_ms);
        assert_eq!(after, RestorationPace::Free);
    }

    fn engine() -> SyncEngine {
        SyncEngine::new(SyncEngineConfig {
            api_origin: "https://api.tearleads.test".to_owned(),
            app_kind: "documents".to_owned(),
            user_id: "user-1".to_owned(),
            device_id: "dev-1".to_owned(),
        })
    }

    /// People who keep changing a folder can overtake every read of it. Such a run
    /// says nothing about the folder and fails, and each change lists it again.
    #[test]
    fn the_pause_after_failed_runs_grows_however_often_the_folder_is_listed() {
        let mut engine = engine();
        engine.request_container_restorations();
        let mut now_ms = 1_000;
        let mut pauses = Vec::new();
        for _ in 0..7 {
            let admitted = engine.scheduler_mut().admit_next(now_ms).unwrap();
            assert!(engine.may_restore_containers(now_ms));
            engine.record_container_restorations(&ContainerRestorationOutcome::default(), now_ms);
            let err = SyncError::RestorationDeferred("overtaken twice".to_owned());
            engine.settle_failed_lane(&admitted.key, admitted.token, now_ms, &err);
            engine.request_container_restorations();
            let next_ms = engine.scheduler_mut().next_wakeup_ms().unwrap();
            assert_eq!(engine.scheduler_mut().admit_next(next_ms - 1), None);
            pauses.push(next_ms - now_ms);
            now_ms = next_ms;
        }
        assert_eq!(
            pauses,
            [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]
        );
    }

    /// Listings, a reconnect and a resumed organization all request the lane.
    #[test]
    fn no_request_starts_a_run_before_its_time() {
        let mut engine = engine();
        assert!(engine.may_restore_containers(1_000));
        let refused = ContainerRestorationOutcome {
            result: RestorationResult::TurnedDown,
            ..ContainerRestorationOutcome::default()
        };
        engine.record_container_restorations(&refused, 1_000);
        engine.request_container_restorations();
        assert_eq!(engine.scheduler_mut().admit_next(2_999), None);

        let lane = SyncLaneKind::ContainerRestorations;
        engine.scheduler_mut().request_immediate(lane, None);
        engine.scheduler_mut().retry_failed_lanes_first();
        let admitted = engine.scheduler_mut().admit_next(2_000).unwrap();
        assert!(!engine.may_restore_containers(2_000));
        engine.settle_lane(&admitted.key, admitted.token);
        assert_eq!(engine.scheduler_mut().admit_next(2_999), None);
        assert!(engine.scheduler_mut().admit_next(3_000).is_some());
        assert!(engine.may_restore_containers(3_000));
    }
}
