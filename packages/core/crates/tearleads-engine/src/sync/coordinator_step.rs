//! Step-driven lifecycle, client-construction, refusal, and lane-parking
//! helpers for [`super::coordinator::SyncEngine`].

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_client::sync::reconciliation::OwedDiscoveryResumeState;

use super::SyncError;
use super::coordinator::SyncEngine;
use super::coordinator_lanes::SyncLaneKind;
use super::coordinator_types::{SyncEngineLifecycle, classify_sync_error};
use super::document_write::random_uuid_v4;
use super::http::{SessionContext, SyncHttpClient};

impl SyncEngine {
    /// Ensures the engine has not been permanently logged out.
    ///
    /// # Errors
    /// Returns [`SyncError::Protocol`] if logged out.
    pub fn ensure_active(&self) -> Result<(), SyncError> {
        match self.lifecycle {
            SyncEngineLifecycle::Active => Ok(()),
            SyncEngineLifecycle::LoggedOut => Err(SyncError::Protocol(
                "sync engine is logged out; create a new engine for a new session".to_owned(),
            )),
        }
    }

    /// Transitions permanently to [`SyncEngineLifecycle::LoggedOut`] and clears
    /// session credentials, parked lanes, and caches.
    pub fn enter_logged_out(&mut self) {
        self.lifecycle = SyncEngineLifecycle::LoggedOut;
        self.session = None;
        self.pause_gate.clear_parked();
        self.lane_refusals.clear();
        self.purge_hint_document_ids.clear();
        self.held_citations.bundles.clear();
        self.held_citations.kek_levels.clear();
        self.tree_ready = false;
        self.owed_resume = OwedDiscoveryResumeState::AwaitingHydration;
    }

    /// Records or clears a refusal code for `key`.
    pub fn record_lane_refusal(&mut self, key: &str, code: Option<SyncRefusalCode>) {
        if let Some(c) = code {
            self.lane_refusals.insert(key.to_owned(), c);
        } else {
            let _ = self.lane_refusals.remove(key);
        }
    }

    /// Marks realtime container interest for resync and records the refusal.
    pub fn record_interest_sync_error(&mut self, err: &SyncError) {
        self.realtime_mut().mark_interest_resync_needed();
        self.record_lane_refusal("realtime:interest", Some(classify_sync_error(err)));
    }

    /// Parks a paused lane for automatic replay when pauses clear.
    pub fn park_lane(&mut self, key: String, kind: SyncLaneKind) {
        self.pause_gate.park(key, kind);
    }

    /// Re-queues all lanes previously parked behind organization sync pauses.
    pub fn replay_parked_lanes(&mut self) {
        for (_, kind) in self.pause_gate.take_parked() {
            self.scheduler.request_immediate(kind, None);
        }
    }

    /// Builds a [`SyncHttpClient`] bound to `config().api_origin` and the active
    /// session (if installed).
    ///
    /// # Errors
    /// Returns [`SyncError`] if `api_origin` is invalid or session binding fails.
    pub fn http_client<'a, H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
        &self,
        http: &'a mut H,
        clock: &'a K,
    ) -> Result<SyncHttpClient<'a, H, K>, SyncError> {
        let mut client = SyncHttpClient::new(&self.config.api_origin, http, clock)?;
        if let Some(sess) = self.session.clone() {
            client.set_session(sess)?;
        }
        Ok(client)
    }

    /// Replaces the stored session snapshot (e.g. after consuming a single-use
    /// `login_ws_ticket`).
    pub fn replace_session_snapshot(&mut self, session: Option<SessionContext>) {
        self.session = session;
    }

    /// Generates a random UUID v4 revalidation revision for parent-lane crawls.
    ///
    /// # Errors
    /// Returns [`SyncError`] on CSPRNG failure.
    pub fn next_revalidation_revision<R: RngPort + ?Sized>(
        rng: &mut R,
    ) -> Result<String, SyncError> {
        random_uuid_v4(rng)
    }
}
