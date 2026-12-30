//! Periodic watermarked catch-up scheduler while online without an
//! acknowledged realtime connection (`DiscoveryLaneResumption.tla`:
//! `PollUnacknowledged`, `tearleads_client::sync::reconciliation::transition_unacknowledged_catch_up`).

use tearleads_client::sync::reconciliation::{
    UnacknowledgedCatchUpEffect, UnacknowledgedCatchUpEvent, UnacknowledgedCatchUpState,
    transition_unacknowledged_catch_up,
};
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::sync::recovery::sync_root_membership::{ParentLaneAdmittedEntry, ParentLaneSlotKind};
use crate::sync::sync_runtime::WasmSyncRuntime;

/// Default periodic watermarked catch-up interval (`60_000 ms`) while online
/// without an acknowledged realtime connection.
pub(crate) const UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS: u64 = 60_000;

/// Closed scheduler state wrapping `transition_unacknowledged_catch_up` for
/// [`WasmSyncRuntime`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UnacknowledgedCatchUpDriver {
    state: UnacknowledgedCatchUpState,
    armed: bool,
    due_at_ms: Option<u64>,
    next_run_id: u64,
    active_crawl_id: Option<u64>,
}

impl Default for UnacknowledgedCatchUpDriver {
    fn default() -> Self {
        Self {
            state: UnacknowledgedCatchUpState::Stopped,
            armed: false,
            due_at_ms: None,
            next_run_id: 1,
            active_crawl_id: None,
        }
    }
}

impl UnacknowledgedCatchUpDriver {
    pub(crate) fn stop(&mut self) {
        let (next, _) =
            transition_unacknowledged_catch_up(self.state, UnacknowledgedCatchUpEvent::Stop);
        self.state = next;
        self.armed = false;
        self.due_at_ms = None;
        self.active_crawl_id = None;
    }

    pub(crate) const fn due_at_ms(&self) -> Option<u64> {
        match self.state {
            UnacknowledgedCatchUpState::Scheduled => self.due_at_ms,
            UnacknowledgedCatchUpState::Stopped
            | UnacknowledgedCatchUpState::Idle
            | UnacknowledgedCatchUpState::Running { .. } => None,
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
        let (next, effect) = transition_unacknowledged_catch_up(self.state, event);
        self.state = next;
        match effect {
            UnacknowledgedCatchUpEffect::Schedule => {
                self.due_at_ms = Some(now_ms.saturating_add(UNACKNOWLEDGED_CATCH_UP_INTERVAL_MS));
            }
            UnacknowledgedCatchUpEffect::Cancel | UnacknowledgedCatchUpEffect::Run => {
                self.due_at_ms = None;
            }
            UnacknowledgedCatchUpEffect::None => {
                if !matches!(next, UnacknowledgedCatchUpState::Scheduled) {
                    self.due_at_ms = None;
                }
            }
        }
        effect
    }

    fn ensure_started(&mut self, eligible: bool, now_ms: u64) {
        if matches!(self.state, UnacknowledgedCatchUpState::Stopped) {
            let _ = self.apply(UnacknowledgedCatchUpEvent::Start { eligible }, now_ms);
        }
    }
}

impl WasmSyncRuntime {
    pub(crate) fn is_unacknowledged_catch_up_eligible(&self) -> bool {
        self.unacknowledged_catch_up.armed
            && self.online
            && self.engine.lifecycle() == SyncEngineLifecycle::Active
            && self.engine.session().is_some()
            && self.executor.is_some()
            && self.session_renewal.allows_sync()
            && !self.is_realtime_acknowledged()
    }

    pub(crate) const fn unacknowledged_catch_up_wakeup_ms(&self) -> Option<u64> {
        self.unacknowledged_catch_up.due_at_ms()
    }

    /// Re-evaluates eligibility (e.g. online/offline, renewal pause/resume,
    /// realtime ack/close) without resetting an already-armed 60-second timer.
    pub(crate) fn evaluate_unacknowledged_catch_up(&mut self, now_ms: u64) {
        let eligible = self.is_unacknowledged_catch_up_eligible();
        if !eligible {
            if let UnacknowledgedCatchUpState::Running { run_id } =
                self.unacknowledged_catch_up.state
                && self.unacknowledged_catch_up.active_crawl_id.is_none()
            {
                let _ = self.unacknowledged_catch_up.apply(
                    UnacknowledgedCatchUpEvent::SweepSettled {
                        eligible: false,
                        run_id,
                    },
                    now_ms,
                );
                return;
            }
            let _ = self.unacknowledged_catch_up.apply(
                UnacknowledgedCatchUpEvent::Evaluate { eligible: false },
                now_ms,
            );
            return;
        }
        if matches!(
            self.unacknowledged_catch_up.state,
            UnacknowledgedCatchUpState::Stopped
        ) {
            self.unacknowledged_catch_up.ensure_started(true, now_ms);
        } else {
            let _ = self.unacknowledged_catch_up.apply(
                UnacknowledgedCatchUpEvent::Evaluate { eligible: true },
                now_ms,
            );
        }
    }

    /// Arms periodic polling once the initial connect attempt has resolved
    /// (whether acknowledged or failed) and reconciles the timer state.
    pub(crate) fn arm_and_evaluate_unacknowledged_catch_up(&mut self, now_ms: u64) {
        self.unacknowledged_catch_up.armed = true;
        self.evaluate_unacknowledged_catch_up(now_ms);
    }

    /// Schedules deferred discovery recovery when credentials are installed on
    /// an unacknowledged online session, or runs immediate recovery and arms
    /// periodic polling when already acknowledged.
    pub(crate) fn schedule_discovery_recovery_on_credentials<
        S: tearleads_client::ports::StoragePort + ?Sized,
    >(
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
            if self.is_realtime_acknowledged() {
                self.arm_and_evaluate_unacknowledged_catch_up(now_ms);
            }
        }
    }

    /// Handles a failed realtime connect/ticket attempt or unacknowledged
    /// close: runs deferred startup discovery once, then arms and evaluates the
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
        self.arm_and_evaluate_unacknowledged_catch_up(now_ms);
    }

    /// Fires the periodic watermarked catch-up sweep once the 60-second
    /// deadline has elapsed while online and unacknowledged.
    pub(crate) fn poll_unacknowledged_catch_up<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
    ) {
        let Some(due_at_ms) = self.unacknowledged_catch_up.due_at_ms() else {
            return;
        };
        if now_ms < due_at_ms {
            return;
        }
        let eligible = self.is_unacknowledged_catch_up_eligible();
        let run_id = self.unacknowledged_catch_up.alloc_run_id();
        let effect = self.unacknowledged_catch_up.apply(
            UnacknowledgedCatchUpEvent::TimerFired { eligible, run_id },
            now_ms,
        );
        if effect == UnacknowledgedCatchUpEffect::Run {
            self.unacknowledged_catch_up.active_crawl_id = None;
            self.engine.request_container_crawl(None);
            self.enqueue_owed_document_lanes(host);
        }
    }

    /// Records that a root parent-lane batch was admitted (`root_crawl_id`),
    /// or settles an unadmitted catch-up run when `active_lanes` is empty.
    pub(crate) fn note_batch_root_crawl_started(
        &mut self,
        parent_id: Option<&str>,
        active_lanes: &[ParentLaneAdmittedEntry],
        now_ms: u64,
    ) {
        let root_crawl_id = active_lanes.iter().find_map(|lane| match lane.kind {
            ParentLaneSlotKind::Admitted { root_crawl_id, .. } => root_crawl_id,
            ParentLaneSlotKind::Membership => None,
        });
        if let Some(crawl_id) = root_crawl_id {
            self.note_root_crawl_started(crawl_id, now_ms);
        } else if parent_id.is_none() {
            self.settle_unadmitted_unacknowledged_catch_up(now_ms);
        }
    }

    /// Releases an unadmitted `Running` catch-up sweep if a root parent lane
    /// returned early or errored before acquiring a `root_crawl_id`.
    pub(crate) fn on_parent_lane_not_admitted(&mut self, parent_id: Option<&str>, now_ms: u64) {
        if parent_id.is_none() {
            self.settle_unadmitted_unacknowledged_catch_up(now_ms);
        }
    }

    fn note_root_crawl_started(&mut self, crawl_id: u64, now_ms: u64) {
        match self.unacknowledged_catch_up.state {
            UnacknowledgedCatchUpState::Stopped => {}
            UnacknowledgedCatchUpState::Running { .. }
                if self.unacknowledged_catch_up.active_crawl_id.is_none() =>
            {
                self.unacknowledged_catch_up.active_crawl_id = Some(crawl_id);
            }
            UnacknowledgedCatchUpState::Idle
            | UnacknowledgedCatchUpState::Scheduled
            | UnacknowledgedCatchUpState::Running { .. } => {
                let run_id = self.unacknowledged_catch_up.alloc_run_id();
                let _ = self
                    .unacknowledged_catch_up
                    .apply(UnacknowledgedCatchUpEvent::SweepStarted { run_id }, now_ms);
                self.unacknowledged_catch_up.active_crawl_id = Some(crawl_id);
            }
        }
    }

    pub(crate) fn note_root_crawl_settled(&mut self, crawl_id: u64, now_ms: u64) {
        if self.unacknowledged_catch_up.active_crawl_id != Some(crawl_id) {
            return;
        }
        self.unacknowledged_catch_up.active_crawl_id = None;
        if let UnacknowledgedCatchUpState::Running { run_id } = self.unacknowledged_catch_up.state {
            let eligible = self.is_unacknowledged_catch_up_eligible();
            let _ = self.unacknowledged_catch_up.apply(
                UnacknowledgedCatchUpEvent::SweepSettled { eligible, run_id },
                now_ms,
            );
        }
    }

    fn settle_unadmitted_unacknowledged_catch_up(&mut self, now_ms: u64) {
        if self.unacknowledged_catch_up.active_crawl_id.is_some() {
            return;
        }
        if let UnacknowledgedCatchUpState::Running { run_id } = self.unacknowledged_catch_up.state {
            let eligible = self.is_unacknowledged_catch_up_eligible();
            let _ = self.unacknowledged_catch_up.apply(
                UnacknowledgedCatchUpEvent::SweepSettled { eligible, run_id },
                now_ms,
            );
        }
    }
}

#[cfg(test)]
#[path = "tests_unacknowledged_catch_up.rs"]
mod tests;
