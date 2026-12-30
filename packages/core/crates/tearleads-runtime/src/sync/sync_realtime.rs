//! Realtime WebSocket ticket minting and connection helpers for
//! [`WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::sync::http_slots::BackgroundPass;
use tearleads_engine::editing::DocumentSessionManager;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::realtime::RealtimeConnectionState;
use tearleads_engine::sync::ws_codec::resolve_ws_ticket;

use crate::host_bridge::{EngineHostCallbacks, FixedClock};
use crate::sync::sync_background::DEFERRED_SEARCH_IDLE_FLUSH_MS;
use crate::sync::sync_effects::{EffectWebSocketPort, PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;
use crate::sync::sync_state::DriverEvent;

#[cfg(test)]
#[path = "tests_asked_people.rs"]
mod tests;

#[must_use]
enum WsTicketApplyOutcome {
    Connected,
    Failed,
}

impl WasmSyncRuntime {
    /// Tells the executor whether the server announces changes now and snapshots
    /// live key-epoch hints. Only something that is about to write starts with
    /// this: it may repeat its steps, and has to ask the same people each time.
    pub(crate) fn follow_announcements(&mut self) {
        let now = self.engine.realtime().announced_organization().cloned();
        let hinted = self.hinted_user_key_epochs.clone();
        if let Some(executor) = self.executor.as_mut() {
            executor.follow_announcements(now);
            executor.replace_hinted_user_key_epochs(hinted);
        }
    }

    pub(crate) fn try_start_realtime_connect<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms,
            ..
        } = *self.engine.realtime().connection_state()
        else {
            return;
        };
        if now_ms < next_reconnect_at_ms {
            return;
        }
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let Ok(mut client) = self.engine.http_client(&mut http, &clock) else {
            return;
        };
        let ticket_res = resolve_ws_ticket(&mut client);
        let api_origin = client.api_origin().to_owned();
        let updated_session = client.session().cloned();
        drop(client);
        if let Some(request) = http.take_captured() {
            let request_id = self.driver.alloc_request_id();
            self.driver.transition(
                DriverEvent::StartHttp(PendingHttpOp::MintWsTicket { request_id }),
                effects,
            );
            effects.push(HostEffect::SendHttp {
                request_id,
                request,
            });
            return;
        }
        self.engine.replace_session_snapshot(updated_session);
        if matches!(
            self.apply_resolved_ws_ticket(&api_origin, ticket_res, now_ms, effects),
            WsTicketApplyOutcome::Failed
        ) {
            self.on_realtime_connect_attempt_failed(host, now_ms);
        }
    }

    pub(crate) fn finish_mint_ws_ticket<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let now_ms = host.now_ms();
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::replay(response);
        let mut client = match self.engine.http_client(&mut http, &clock) {
            Ok(c) => c,
            Err(err) => {
                self.engine.realtime_mut().record_connect_failure(now_ms);
                self.engine.record_lane_failure("realtime:connect", &err);
                self.on_realtime_connect_attempt_failed(host, now_ms);
                return;
            }
        };
        let ticket_res = resolve_ws_ticket(&mut client);
        let api_origin = client.api_origin().to_owned();
        let updated_session = client.session().cloned();
        drop(client);
        self.engine.replace_session_snapshot(updated_session);
        if matches!(
            self.apply_resolved_ws_ticket(&api_origin, ticket_res, now_ms, effects),
            WsTicketApplyOutcome::Failed
        ) {
            self.on_realtime_connect_attempt_failed(host, now_ms);
        }
    }

    fn apply_resolved_ws_ticket(
        &mut self,
        api_origin: &str,
        ticket_res: Result<String, tearleads_engine::sync::SyncError>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) -> WsTicketApplyOutcome {
        let outcome = match ticket_res {
            Ok(ticket) => {
                let mut ws = EffectWebSocketPort::new(self.driver.ws_state());
                let res = self
                    .engine
                    .realtime_mut()
                    .connect_with_ticket(api_origin, &ticket, &mut ws, now_ms);
                let (ws_state, ws_effects) = ws.into_parts();
                self.driver
                    .transition(DriverEvent::WsStateChanged(ws_state), effects);
                effects.extend(ws_effects);
                res
            }
            Err(err) => {
                self.engine.realtime_mut().record_connect_failure(now_ms);
                Err(err)
            }
        };
        match outcome {
            Ok(_) => {
                self.engine.clear_lane_failure("realtime:connect");
                WsTicketApplyOutcome::Connected
            }
            Err(err) => {
                self.engine.record_lane_failure("realtime:connect", &err);
                WsTicketApplyOutcome::Failed
            }
        }
    }

    fn compute_next_wakeup_ms(&self, now_ms: u64) -> Option<u64> {
        if !self.online || self.engine.lifecycle() != SyncEngineLifecycle::Active {
            return None;
        }
        let login_deadline = min_opt_u64(
            self.login_enrollment_deadline_ms(),
            self.removal_rotation_deadline_ms(),
        );
        if self.engine.session().is_none() {
            return login_deadline;
        }
        // A held read keeps its slot, so a renewal waits for it too.
        if self.driver.has_released_response() {
            return Some(now_ms);
        }
        if !self.session_renewal.allows_sync() {
            let in_flight = self.driver.is_http_in_flight();
            let renewal = self
                .session_renewal
                .due_at_ms()
                .filter(|&due| !in_flight || due > now_ms);
            return min_opt_u64(renewal, login_deadline);
        }
        // Work that is due but held back starts when what holds it back ends,
        // which a response or the end of the drain lease announces.
        let blocked = !self.admits_background(BackgroundPass::Other, None, now_ms)
            || (!self.pending_policy_cache_clear.is_idle()
                && self.driver.has_open_policy_consumer());
        let keep = |deadline: u64| !blocked || deadline > now_ms;
        let ws_reconnect = if let RealtimeConnectionState::Disconnected {
            next_reconnect_at_ms,
            ..
        } = *self.engine.realtime().connection_state()
        {
            keep(next_reconnect_at_ms).then_some(next_reconnect_at_ms)
        } else {
            None
        };
        let refresh = self
            .engine
            .realtime()
            .next_reconnect_refresh_at_ms()
            .filter(|&t| keep(t));
        let unacknowledged_catch_up = self
            .unacknowledged_catch_up_wakeup_ms()
            .filter(|&t| keep(t));
        let lanes = self
            .engine
            .scheduler()
            .next_wakeup_ms()
            .filter(|&t| keep(t));
        let held_back = min_opt_u64(
            self.driver.drain_deadline_ms(now_ms),
            self.unused_files_wakeup_ms(now_ms),
        );
        let names = min_opt_u64(
            min_opt_u64(
                self.group_names_wakeup_ms().filter(|&t| keep(t)),
                self.org_policy_warm_wakeup_ms().filter(|&t| t > now_ms),
            ),
            self.org_read_model_retry_wakeup_ms()
                .filter(|&t| t > now_ms),
        );
        // One that is due waits for the work in flight, and starts with its answer.
        let session_user = self.engine.session().map(|s| s.user_id.as_str());
        let acknowledged = self.is_realtime_acknowledged();
        let quiet = self.is_shared_rotation_quiet(now_ms);
        let enrollment = min_opt_u64(
            self.enrollment_retry
                .due_at_ms_for(session_user)
                .filter(|&t| t > now_ms),
            min_opt_u64(
                self.personal_org_rotation
                    .due_at_ms_for(session_user, acknowledged)
                    .filter(|&t| t > now_ms),
                self.shared_org_rotation
                    .due_at_ms_for(session_user, quiet, acknowledged)
                    .filter(|&t| t > now_ms),
            ),
        );
        min_opt_u64(
            min_opt_u64(
                min_opt_u64(
                    min_opt_u64(min_opt_u64(ws_reconnect, refresh), unacknowledged_catch_up),
                    lanes,
                ),
                min_opt_u64(min_opt_u64(names, held_back), enrollment),
            ),
            login_deadline,
        )
    }

    pub(crate) fn reconcile_wakeup_timer(
        &mut self,
        now_ms: u64,
        editing_sessions: &DocumentSessionManager,
        effects: &mut Vec<HostEffect>,
    ) {
        let deferred_search_at_ms = editing_sessions
            .next_deferred_search_flush_ms(DEFERRED_SEARCH_IDLE_FLUSH_MS)
            .filter(|&t| t > now_ms);
        let desired_at_ms = min_opt_u64(self.compute_next_wakeup_ms(now_ms), deferred_search_at_ms);
        self.driver.transition(
            DriverEvent::ReconcileTimer {
                now_ms,
                desired_at_ms,
            },
            effects,
        );
    }
}

const fn min_opt_u64(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(if x < y { x } else { y }),
        (Some(x), None) | (None, Some(x)) => Some(x),
        (None, None) => None,
    }
}
