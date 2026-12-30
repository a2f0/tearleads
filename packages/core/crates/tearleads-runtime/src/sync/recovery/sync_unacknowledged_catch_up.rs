//! Periodic watermarked catch-up scheduler while online without an
//! acknowledged realtime connection (`DiscoveryLaneResumption.tla`:
//! `PollUnacknowledged`, `tearleads_client::sync::reconciliation::transition_unacknowledged_catch_up`).

use tearleads_client::ports::StoragePort;
use tearleads_client::sync::reconciliation::{
    UnacknowledgedCatchUpEffect, UnacknowledgedCatchUpEvent, UnacknowledgedCatchUpState,
    transition_unacknowledged_catch_up,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::{AdmittedLane, SyncEngineLifecycle};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync::recovery::sync_root_membership::{ParentLaneAdmittedEntry, ParentLaneSlotKind};
use crate::sync::sync_runtime::WasmSyncRuntime;

/// Default periodic watermarked catch-up interval (`60_000 ms`) while online
/// without an acknowledged realtime connection.
pub(crate) const UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS: u64 = 60_000;

/// Closed phase of [`UnacknowledgedCatchUpDriver`] so deadline and crawl-ID
/// attachments cannot drift out of sync with `UnacknowledgedCatchUpState`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum CatchUpPhase {
    #[default]
    Stopped,
    Idle,
    Scheduled {
        due_at_ms: u64,
    },
    AwaitingCrawl {
        run_id: u64,
    },
    Crawling {
        run_id: u64,
        crawl_id: u64,
    },
}

impl CatchUpPhase {
    const fn model_state(self) -> UnacknowledgedCatchUpState {
        match self {
            Self::Stopped => UnacknowledgedCatchUpState::Stopped,
            Self::Idle => UnacknowledgedCatchUpState::Idle,
            Self::Scheduled { .. } => UnacknowledgedCatchUpState::Scheduled,
            Self::AwaitingCrawl { run_id } | Self::Crawling { run_id, .. } => {
                UnacknowledgedCatchUpState::Running { run_id }
            }
        }
    }
}

/// Closed scheduler state wrapping `transition_unacknowledged_catch_up` for
/// [`WasmSyncRuntime`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UnacknowledgedCatchUpDriver {
    phase: CatchUpPhase,
    next_run_id: u64,
}

impl Default for UnacknowledgedCatchUpDriver {
    fn default() -> Self {
        Self {
            phase: CatchUpPhase::Stopped,
            next_run_id: 1,
        }
    }
}

impl UnacknowledgedCatchUpDriver {
    pub(crate) fn stop(&mut self) {
        let _ = self.apply(UnacknowledgedCatchUpEvent::Stop, 0);
    }

    pub(crate) const fn due_at_ms(&self) -> Option<u64> {
        match self.phase {
            CatchUpPhase::Scheduled { due_at_ms } => Some(due_at_ms),
            CatchUpPhase::Stopped
            | CatchUpPhase::Idle
            | CatchUpPhase::AwaitingCrawl { .. }
            | CatchUpPhase::Crawling { .. } => None,
        }
    }

    fn alloc_run_id(&mut self) -> u64 {
        let id = self.next_run_id;
        self.next_run_id = self.next_run_id.wrapping_add(1).max(1);
        id
    }

    fn apply(
        &mut self,
        event: UnacknowledgedCatchUpEvent,
        now_ms: u64,
    ) -> UnacknowledgedCatchUpEffect {
        let (next, effect) = transition_unacknowledged_catch_up(self.phase.model_state(), event);
        self.phase = match next {
            UnacknowledgedCatchUpState::Stopped => CatchUpPhase::Stopped,
            UnacknowledgedCatchUpState::Idle => CatchUpPhase::Idle,
            UnacknowledgedCatchUpState::Scheduled => {
                let due_at_ms = match (self.phase, effect) {
                    (CatchUpPhase::Scheduled { due_at_ms }, UnacknowledgedCatchUpEffect::None) => {
                        due_at_ms
                    }
                    _ => now_ms.saturating_add(UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS),
                };
                CatchUpPhase::Scheduled { due_at_ms }
            }
            UnacknowledgedCatchUpState::Running { run_id } => match self.phase {
                CatchUpPhase::Crawling {
                    run_id: active_run,
                    crawl_id,
                } if active_run == run_id => CatchUpPhase::Crawling { run_id, crawl_id },
                _ => CatchUpPhase::AwaitingCrawl { run_id },
            },
        };
        effect
    }

    fn evaluate(&mut self, eligible: bool, now_ms: u64) {
        if !eligible {
            if let CatchUpPhase::AwaitingCrawl { run_id } = self.phase {
                let _ = self.apply(
                    UnacknowledgedCatchUpEvent::SweepSettled {
                        eligible: false,
                        run_id,
                    },
                    now_ms,
                );
                return;
            }
            let _ = self.apply(
                UnacknowledgedCatchUpEvent::Evaluate { eligible: false },
                now_ms,
            );
            return;
        }
        let event = if matches!(self.phase, CatchUpPhase::Stopped) {
            UnacknowledgedCatchUpEvent::Start { eligible: true }
        } else {
            UnacknowledgedCatchUpEvent::Evaluate { eligible: true }
        };
        let _ = self.apply(event, now_ms);
    }

    fn poll_due(&mut self, eligible: bool, now_ms: u64) -> bool {
        let Some(due_at_ms) = self.due_at_ms() else {
            return false;
        };
        if now_ms < due_at_ms {
            return false;
        }
        let run_id = self.alloc_run_id();
        let effect = self.apply(
            UnacknowledgedCatchUpEvent::TimerFired { eligible, run_id },
            now_ms,
        );
        effect == UnacknowledgedCatchUpEffect::Run
    }

    fn bind_root_crawl(&mut self, crawl_id: u64, preserve_pending_ack_deadline: bool, now_ms: u64) {
        match self.phase {
            CatchUpPhase::Stopped => {}
            CatchUpPhase::Scheduled { .. } if preserve_pending_ack_deadline => {
                // Keep the original 60-second deadline ticking while deferred
                // startup discovery is still pending on a hung first socket so
                // external refreshes cannot starve it indefinitely.
            }
            CatchUpPhase::AwaitingCrawl { run_id } => {
                self.phase = CatchUpPhase::Crawling { run_id, crawl_id };
            }
            CatchUpPhase::Idle | CatchUpPhase::Scheduled { .. } | CatchUpPhase::Crawling { .. } => {
                let run_id = self.alloc_run_id();
                let _ = self.apply(UnacknowledgedCatchUpEvent::SweepStarted { run_id }, now_ms);
                self.phase = CatchUpPhase::Crawling { run_id, crawl_id };
            }
        }
    }

    fn settle_root_crawl(&mut self, crawl_id: u64, eligible: bool, now_ms: u64) {
        let CatchUpPhase::Crawling {
            run_id,
            crawl_id: active_id,
        } = self.phase
        else {
            return;
        };
        if active_id != crawl_id {
            return;
        }
        let _ = self.apply(
            UnacknowledgedCatchUpEvent::SweepSettled { eligible, run_id },
            now_ms,
        );
    }

    fn settle_unadmitted(&mut self, eligible: bool, now_ms: u64) {
        if let CatchUpPhase::AwaitingCrawl { run_id } = self.phase {
            let _ = self.apply(
                UnacknowledgedCatchUpEvent::SweepSettled { eligible, run_id },
                now_ms,
            );
        }
    }
}

impl WasmSyncRuntime {
    pub(crate) fn is_unacknowledged_catch_up_eligible(&self) -> bool {
        self.online
            && self.engine.lifecycle() == SyncEngineLifecycle::Active
            && self.engine.session().is_some()
            && self.executor.is_some()
            && self.session_renewal.allows_sync()
            && !self.is_realtime_acknowledged()
    }

    pub(crate) const fn unacknowledged_catch_up_wakeup_ms(&self) -> Option<u64> {
        self.unacknowledged_catch_up.due_at_ms()
    }

    /// Re-evaluates eligibility (e.g. credentials installed, online/offline,
    /// renewal pause/resume, realtime ack/close) without resetting an
    /// already-armed 60-second timer.
    pub(crate) fn evaluate_unacknowledged_catch_up(&mut self, now_ms: u64) {
        let eligible = self.is_unacknowledged_catch_up_eligible();
        self.unacknowledged_catch_up.evaluate(eligible, now_ms);
    }

    /// Schedules deferred discovery recovery when credentials are installed on
    /// an unacknowledged online session (still arming the 60-second catch-up
    /// deadline so a hung first socket without `known_containers_ack` cannot
    /// stall recovery), or runs immediate recovery when already acknowledged or
    /// offline.
    pub(crate) fn schedule_discovery_recovery_on_credentials<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        now_ms: u64,
    ) {
        if self.online
            && !self.engine.realtime().is_acknowledged()
            && self.session_renewal.allows_sync()
        {
            self.pending_ack_discovery_recovery = true;
        } else {
            self.pending_ack_discovery_recovery = false;
            self.enqueue_durable_discovery_syncs(storage);
        }
        self.evaluate_unacknowledged_catch_up(now_ms);
    }

    /// Handles a failed realtime connect/ticket attempt or unacknowledged
    /// close: releases deferred startup discovery once, then reconciles the
    /// 60-second periodic catch-up timer without resetting an existing deadline
    /// across flapping reconnect failures.
    pub(crate) fn on_realtime_connect_attempt_failed<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
    ) {
        if std::mem::take(&mut self.pending_ack_discovery_recovery) {
            let mut storage = HostStoragePort::new(host);
            self.enqueue_durable_discovery_syncs(&mut storage);
        }
        self.evaluate_unacknowledged_catch_up(now_ms);
    }

    /// Fires the periodic watermarked catch-up sweep once the 60-second
    /// deadline has elapsed while online and unacknowledged, also releasing
    /// deferred startup discovery if the first socket hung without an ack.
    pub(crate) fn poll_unacknowledged_catch_up<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
    ) {
        let eligible = self.is_unacknowledged_catch_up_eligible();
        if self.unacknowledged_catch_up.poll_due(eligible, now_ms) {
            if std::mem::take(&mut self.pending_ack_discovery_recovery) {
                let mut storage = HostStoragePort::new(host);
                self.enqueue_durable_discovery_syncs(&mut storage);
            }
            self.engine.request_container_crawl(None);
            self.enqueue_owed_document_lanes(host);
        }
    }

    /// Stamps `record_reconnect_crawl_started()` onto an admitted `"root"` lane
    /// only after `build_active_parent_lanes` has succeeded (so a mid-batch
    /// build error can never leak `Crawling` reconnect state), and binds the
    /// catch-up driver to that crawl ID.
    pub(crate) fn note_batch_root_crawl_started(
        &mut self,
        batch_admitted: &[(AdmittedLane, Option<String>)],
        active_lanes: &mut [ParentLaneAdmittedEntry],
        now_ms: u64,
    ) {
        let mut started_crawl_id = None;
        for lane in active_lanes {
            if lane.entry.parent_id.is_none()
                && let ParentLaneSlotKind::Admitted { root_crawl_id, .. } = &mut lane.kind
            {
                let crawl_id = self.engine.realtime_mut().record_reconnect_crawl_started();
                *root_crawl_id = Some(crawl_id);
                started_crawl_id = Some(crawl_id);
                break;
            }
        }
        if let Some(crawl_id) = started_crawl_id {
            self.unacknowledged_catch_up.bind_root_crawl(
                crawl_id,
                self.pending_ack_discovery_recovery,
                now_ms,
            );
        } else {
            debug_assert!(
                !batch_admitted.iter().any(|(_, pid)| pid.is_none()),
                "build_active_parent_lanes must never drop an admitted root lane"
            );
        }
    }

    /// Notifies root-refresh tracking for every unsettled lane (including index
    /// 0), releases unsettled extra admitted parent-lane scheduler tokens
    /// (skipping index 0, which `start_parent_lane`'s caller fails unless
    /// already settled, and skipping any lane `build_active_parent_lanes`
    /// already settled as paused or tombstoned), settles any unadmitted
    /// catch-up sweep if `"root"` was in the batch, and suppresses caller
    /// failure when index 0 was already settled.
    pub(crate) fn handle_unbuilt_parent_batch(
        &mut self,
        batch_admitted: &[(AdmittedLane, Option<String>)],
        settled: &[bool],
        now_ms: u64,
        err: (&'static str, String),
    ) -> Result<crate::sync::sync_lanes::LaneStartOutcome, (&'static str, String)> {
        let refresh_epoch = self.root_refresh_epoch;
        let sync_err = SyncError::Protocol(format!("{}: {}", err.0, err.1));
        for (idx, (lane, pid)) in batch_admitted.iter().enumerate() {
            if settled.get(idx).copied().unwrap_or(false) {
                continue;
            }
            self.on_parent_lane_failed(pid.as_deref(), refresh_epoch);
            if idx > 0 {
                self.fail_live_lane(&lane.key, lane.token, now_ms, &sync_err);
            }
        }
        if batch_admitted.iter().any(|(_, pid)| pid.is_none()) {
            self.settle_unadmitted_unacknowledged_catch_up(now_ms);
        }
        if settled.first().copied().unwrap_or(false) {
            Ok(crate::sync::sync_lanes::LaneStartOutcome::Settled)
        } else {
            Err(err)
        }
    }

    /// Releases an unadmitted `AwaitingCrawl` catch-up sweep if a root parent
    /// lane returned early before acquiring a `root_crawl_id`.
    pub(crate) fn on_parent_lane_not_admitted(&mut self, parent_id: Option<&str>, now_ms: u64) {
        if parent_id.is_none() {
            self.settle_unadmitted_unacknowledged_catch_up(now_ms);
        }
    }

    pub(crate) fn note_root_crawl_settled(&mut self, crawl_id: u64, now_ms: u64) {
        let eligible = self.is_unacknowledged_catch_up_eligible();
        self.unacknowledged_catch_up
            .settle_root_crawl(crawl_id, eligible, now_ms);
    }

    fn settle_unadmitted_unacknowledged_catch_up(&mut self, now_ms: u64) {
        let eligible = self.is_unacknowledged_catch_up_eligible();
        self.unacknowledged_catch_up
            .settle_unadmitted(eligible, now_ms);
    }
}

#[cfg(test)]
#[path = "tests_unacknowledged_catch_up.rs"]
mod tests;
