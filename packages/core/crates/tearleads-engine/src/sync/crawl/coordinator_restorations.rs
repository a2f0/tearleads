//! How often the engine reads removed folders that a listing has named again.
//!
//! A listing is unsigned, so a server could start a read with each one it sends.
//! Every run that shows no folder therefore doubles the time to the next.

use tearleads_client::ports::{ClockPort, SqlQuery, SqlValue, StoragePort, WebSocketPort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::document_runtime::list_document_attachment_repairs_requested;
use tearleads_client::repos::documents::{find_document_by_server_id, get_document};

use crate::blobs::BlobStorePort;

use super::step_container_restore::{ContainerRestorationOutcome, RestorationResult};
use crate::sync::SyncError;
use crate::sync::coordinator::SyncEngine;
#[cfg(target_arch = "wasm32")]
use crate::sync::coordinator_lanes::{DEFAULT_LANE_BACKOFF_MS, MAX_LANE_BACKOFF_MS};
use crate::sync::coordinator_lanes::{SyncLaneKind, SyncLaneScheduler};
use crate::sync::crawl::containers_types::ParentLaneCrawlOutcome;
use crate::sync::realtime::RealtimeEffects;
use crate::sync::transport::coordinator_types::SyncEngineDeps;
use crate::sync::transport::http_preparation::MIN_PREPARATION_PAUSE_MS;
use crate::sync::transport::lane_ports::PortTypes;

impl SyncLaneScheduler {
    /// `(base_ms, max_ms)` local backoff bounds (`(2_000, 60_000)` on `wasm32`).
    #[must_use]
    pub const fn backoff_bounds(&self) -> (u64, u64) {
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.backoff_bounds
        }
        #[cfg(target_arch = "wasm32")]
        {
            (DEFAULT_LANE_BACKOFF_MS, MAX_LANE_BACKOFF_MS)
        }
    }

    /// The pause after a failure that followed `failures` others: the one that the server
    /// asked for, or else the general one, doubled for each of them. A server that asks for
    /// none gets a short one, so that it cannot make the device ask without end.
    #[must_use]
    pub fn pause_ms(&self, failures: u32, asked_ms: Option<u64>) -> u64 {
        let (base_ms, max_ms) = self.backoff_bounds();
        asked_ms
            .map_or(base_ms, |ms| ms.max(MIN_PREPARATION_PAUSE_MS))
            .saturating_mul(1_u64 << failures.min(8))
            .min(max_ms)
    }

    /// Overrides `(base_ms, max_ms)` backoff bounds for native test harnesses.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn set_backoff_bounds(&mut self, base_ms: u64, max_ms: u64) {
        let base = base_ms.max(1);
        self.backoff_bounds = (base, max_ms.max(base));
    }
}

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
    const fn after_run(self, result: RestorationResult, now_ms: u64, bounds: (u64, u64)) -> Self {
        match (result, self) {
            (RestorationResult::Shown, _) => Self::Free,
            // No answer about a folder starts no pause.
            (RestorationResult::Unanswered, _) => self,
            (RestorationResult::TurnedDown, Self::Free) => Self::wait(1, now_ms, bounds),
            (RestorationResult::TurnedDown, Self::Waiting { runs, .. }) => {
                Self::wait(runs.saturating_add(1), now_ms, bounds)
            }
        }
    }

    const fn wait(runs: u32, now_ms: u64, (base_ms, max_ms): (u64, u64)) -> Self {
        let doublings = if runs > 6 { 5 } else { runs - 1 };
        let pause = base_ms.saturating_mul(1_u64 << doublings);
        let pause = if pause > max_ms { max_ms } else { pause };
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
        let bounds = self.scheduler.backoff_bounds();
        self.restoration_pace = self
            .restoration_pace
            .after_run(outcome.result, now_ms, bounds);
        if outcome.more_owed {
            self.request_container_restorations();
        }
    }

    /// Wakes the lanes of folders that `ContainerRestorationStep` just verified
    /// and restored, and marks each restored folder so its next completed
    /// document-lane crawl wakes its documents and attachments once without
    /// loosening exponential backoff for persistent failures.
    pub fn wake_restored_container_lanes(&mut self, listed: &ParentLaneCrawlOutcome) {
        for cid in &listed.hydrated_container_ids {
            self.wake_container_lanes(cid);
            let _ = self.restored_document_lane_ids.insert(cid.clone());
        }
        for (cid, meta_id) in &listed.metadata_sync_container_ids {
            self.wake_lane(&format!("meta:{cid}:{meta_id}"));
        }
    }

    fn wake_lane(&mut self, key: &str) {
        if let Some(lane) = self.scheduler.lanes.get_mut(key) {
            lane.wake();
        }
    }

    fn wake_container_lanes(&mut self, container_id: &str) {
        for lane in self.scheduler.lanes.values_mut_unordered() {
            if lane.kind.target_container_id() == Some(container_id) {
                lane.wake();
            }
        }
    }

    pub(in crate::sync) fn request_corrected_name<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        container_id: &str,
        document_id: &str,
    ) -> Result<(), SyncError> {
        let signed_id = get_container(storage, container_id)?
            .and_then(|folder| folder.metadata_document_id)
            .filter(|signed_id| signed_id != document_id);
        if let Some(signed_id) = signed_id {
            self.request_metadata_document_sync(container_id.to_owned(), signed_id);
        }
        Ok(())
    }

    pub(in crate::sync) fn request_listed_followups(&mut self, outcome: &ParentLaneCrawlOutcome) {
        if !outcome.hydrated_container_ids.is_empty() {
            self.replay_parked_lanes();
        }
        for cid in &outcome.hydrated_container_ids {
            self.request_document_lane_crawl(cid.clone());
        }
        for (cid, doc_id) in &outcome.metadata_sync_container_ids {
            self.request_metadata_document_sync(cid.clone(), doc_id.clone());
        }
        if outcome.owes_restoration {
            self.request_container_restorations();
        }
    }

    /// Returns whether `document_id` currently owes a holder-side missing-blob
    /// repair check on its next `AttachmentSync` pass.
    #[must_use]
    pub fn has_attachment_repair_check(&self, document_id: &str) -> bool {
        self.attachment_repair_document_ids.contains(document_id)
    }

    /// Takes and clears whether `document_id` owes a holder-side missing-blob
    /// repair check on its next `AttachmentSync` pass.
    pub fn take_attachment_repair_check(&mut self, document_id: &str) -> bool {
        self.attachment_repair_document_ids.remove(document_id)
    }

    /// Marks `document_id` as owing a holder-side missing-blob repair check on
    /// its next `AttachmentSync` pass (used when a repair pass fails transiently).
    pub fn mark_attachment_repair_check(&mut self, document_id: String) {
        self.attachment_repair_document_ids.insert(document_id);
    }

    /// Enqueues durable holder-side missing-blob repair checks persisted in
    /// `documents.attachment_repair_requested_at` across restarts and failed
    /// multi-page crawls.
    pub(in crate::sync) fn enqueue_requested_attachment_repairs<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        limit: i64,
    ) {
        for (local_id, doc_id) in
            list_document_attachment_repairs_requested(storage, app_kind, limit).unwrap_or_default()
        {
            self.attachment_repair_document_ids.insert(doc_id.clone());
            self.request_attachment_sync(local_id, doc_id);
        }
    }

    /// Enqueues `AttachmentSync` with holder-side missing-blob repair checks
    /// for locally known documents flagged by a container document listing.
    pub fn enqueue_attachment_repair_followups<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        repair_doc_ids: &[String],
    ) {
        for doc_id in repair_doc_ids {
            if let Ok(Some(doc)) = find_document_by_server_id(storage, app_kind, doc_id) {
                self.attachment_repair_document_ids.insert(doc_id.clone());
                self.wake_lane(&format!("blob:{doc_id}"));
                self.request_attachment_sync(doc.local_id, doc_id.clone());
            }
        }
    }

    pub(in crate::sync) fn apply_post_sync_realtime_effects<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        effects: &RealtimeEffects,
    ) -> Result<(), SyncError> {
        for doc_id in &effects.repair_attachment_document_ids {
            if let Some(doc) = find_document_by_server_id(storage, app_kind, doc_id)? {
                self.attachment_repair_document_ids
                    .insert(doc_id.to_owned());
                self.wake_lane(&format!("blob:{doc_id}"));
                self.request_attachment_sync(doc.local_id, doc_id.to_owned());
            } else if let Some(cids) = effects.sync_document_containers.get(doc_id) {
                for cid in cids {
                    self.request_document_lane_crawl(cid.to_owned());
                }
            }
        }
        for doc_id in &effects.attachment_changed_document_ids {
            if let Some(doc) = find_document_by_server_id(storage, app_kind, doc_id)?
                && get_document(storage, app_kind, &doc.local_id)?
                    .is_some_and(|row| row.sync_failure.is_blob_bytes_missing())
            {
                self.wake_lane(&format!("blob:{doc_id}"));
                self.request_attachment_sync(doc.local_id, doc_id.to_owned());
            }
        }
        self.record_purge_hints(&effects.purge_hint_document_ids);
        Ok(())
    }

    /// Enqueues follow-up document sync lanes after a container document-lane
    /// crawl, waking backed-off `doc:`/`blob:` lanes once when the container
    /// was freshly restored (and for newly discovered documents whose prior
    /// failure was an access refusal).
    pub fn enqueue_document_lane_followups<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        app_kind: &str,
        container_id: &str,
        discovered_ids: &[String],
        lane_completed: bool,
    ) {
        let was_restored = lane_completed && self.restored_document_lane_ids.remove(container_id);
        if was_restored {
            self.wake_restored_container_documents(storage, container_id);
        }
        for doc_id in discovered_ids {
            if let Ok(Some(doc)) = find_document_by_server_id(storage, app_kind, doc_id) {
                self.clear_doc_and_blob_backoff_if_warranted(doc_id, was_restored);
                self.request_document_sync(doc.local_id, doc_id.clone());
            }
        }
    }

    fn wake_restored_container_documents<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        container_id: &str,
    ) {
        let Ok(res) = storage.exec(&SqlQuery {
            sql: r#"SELECT document_id FROM "document_container_projection"
                    WHERE container_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(container_id.to_owned())],
        }) else {
            return;
        };
        for row in &res.rows {
            if let Some(SqlValue::Text(doc_id)) = row.columns.get("document_id") {
                self.clear_doc_and_blob_backoff_if_warranted(doc_id, true);
            }
        }
    }

    fn clear_doc_and_blob_backoff_if_warranted(&mut self, doc_id: &str, was_restored: bool) {
        for key in [format!("doc:{doc_id}"), format!("blob:{doc_id}")] {
            if was_restored {
                self.wake_lane(&key);
            } else if self.lane_failed_with_access_loss(&key) {
                self.scheduler.clear_backoff(&key);
            }
        }
    }

    fn lane_failed_with_access_loss(&self, key: &str) -> bool {
        self.lane_failures
            .get(key)
            .is_some_and(|failure| failure.latest_is_http_access_loss)
    }

    /// Requests what the folders of a run owe next.
    pub(in crate::sync) fn pass_on_restored_containers<P: PortTypes, W, B>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, P, W, B>,
        done: &ContainerRestorationOutcome,
    ) where
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
    {
        self.wake_restored_container_lanes(&done.listed);
        self.request_listed_followups(&done.listed);
        if done.listed.woken_create_intents {
            self.request_local_intents_replay();
        }
        for cid in &done.listed.hydrated_container_ids {
            self.request_container_crawl(Some(cid.clone()));
        }
        self.declare_interest(deps);
        self.record_container_restorations(done, deps.clock.now_ms());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::SyncError;
    use crate::sync::coordinator::SyncEngineConfig;

    use crate::sync::coordinator_lanes::{DEFAULT_LANE_BACKOFF_MS, MAX_LANE_BACKOFF_MS};

    #[test]
    fn runs_that_show_nothing_come_at_most_once_a_minute() {
        let bounds = (DEFAULT_LANE_BACKOFF_MS, MAX_LANE_BACKOFF_MS);
        let mut pace = RestorationPace::Free;
        let mut now_ms = 1_000;
        let mut pauses = Vec::new();
        for _ in 0..8 {
            pace = pace.after_run(RestorationResult::TurnedDown, now_ms, bounds);
            pauses.push(pace.not_before_ms() - now_ms);
            now_ms = pace.not_before_ms();
        }
        assert_eq!(
            pauses,
            [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]
        );
        // No answer is no reason to wait longer, and a folder shown ends the wait.
        assert_eq!(
            pace.after_run(RestorationResult::Unanswered, now_ms, bounds),
            pace
        );
        let after = pace.after_run(RestorationResult::Shown, now_ms, bounds);
        assert_eq!(after, RestorationPace::Free);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn custom_backoff_bounds_scale_lane_and_restoration_waits() {
        let mut engine = engine();
        engine.scheduler_mut().set_backoff_bounds(100, 500);
        let refused = ContainerRestorationOutcome {
            result: RestorationResult::TurnedDown,
            ..ContainerRestorationOutcome::default()
        };
        let mut now_ms = 1_000;
        let mut restoration_pauses = Vec::new();
        for _ in 0..5 {
            engine.record_container_restorations(&refused, now_ms);
            let next_ms = engine.restoration_pace.not_before_ms();
            restoration_pauses.push(next_ms - now_ms);
            now_ms = next_ms;
        }
        assert_eq!(restoration_pauses, [100, 200, 400, 500, 500]);

        let mut lane_pauses = Vec::new();
        let lane = SyncLaneKind::LocalIntents;
        engine.scheduler_mut().request_immediate(lane, None);
        let mut lane_now = 10_000;
        for _ in 0..5 {
            let admitted = engine.scheduler_mut().admit_next(lane_now).unwrap();
            assert!(engine.scheduler_mut().settle_failure(
                &admitted.key,
                admitted.token,
                lane_now,
                None
            ));
            let next_ms = engine.scheduler_mut().next_wakeup_ms().unwrap();
            lane_pauses.push(next_ms - lane_now);
            lane_now = next_ms;
        }
        assert_eq!(lane_pauses, [100, 200, 400, 500, 500]);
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
            let err = SyncError::ReadDeferred("overtaken twice".to_owned());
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

#[cfg(test)]
#[path = "coordinator_restorations_wake_tests.rs"]
mod wake_tests;
