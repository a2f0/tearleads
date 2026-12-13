//! Realtime WebSocket ticket minting and connection helpers for
//! [`WasmSyncRuntime`].

use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_engine::sync::coordinator::classify_sync_error;
use tearleads_engine::sync::realtime::RealtimeConnectionState;
use tearleads_engine::sync::ws_codec::resolve_ws_ticket;

use crate::host_bridge::{EngineHostCallbacks, FixedClock};
use crate::sync_effects::{EffectWebSocketPort, PendingHttpOp, StepHttpPort};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

impl WasmSyncRuntime {
    pub(crate) fn try_start_realtime_connect(
        &mut self,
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
        self.apply_resolved_ws_ticket(&api_origin, ticket_res, now_ms, effects);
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
                self.engine
                    .record_lane_refusal("realtime:connect", Some(classify_sync_error(&err)));
                return;
            }
        };
        let ticket_res = resolve_ws_ticket(&mut client);
        let api_origin = client.api_origin().to_owned();
        let updated_session = client.session().cloned();
        drop(client);
        self.engine.replace_session_snapshot(updated_session);
        self.apply_resolved_ws_ticket(&api_origin, ticket_res, now_ms, effects);
    }

    fn apply_resolved_ws_ticket(
        &mut self,
        api_origin: &str,
        ticket_res: Result<String, tearleads_engine::sync::SyncError>,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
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
            Ok(_) => self.engine.record_lane_refusal("realtime:connect", None),
            Err(err) => {
                self.engine
                    .record_lane_refusal("realtime:connect", Some(classify_sync_error(&err)));
            }
        }
    }
}
