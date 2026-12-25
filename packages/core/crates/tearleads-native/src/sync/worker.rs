//! Foreground [`super::runtime::NativeSyncDriver`] actor loop:
//! dispatches effect batches, polls active WebSocket frames, fires due timers,
//! and delivers results back into the engine with slice-revision diffing.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};

use tearleads_client::ports::{PortError, WebSocketFrame, WebSocketPort as _, WebSocketState};
use tearleads_host::ws_port::{NativeWebSocketPort, WebSocketPoll};
use tearleads_proto::engine::v1 as pb;

use super::events::{NativePushEvent, PushEventQueue};
use super::http::{handle_completed_http, spawn_http_effect, spawn_ws_dial};
use super::proto::{
    decode_rpc_payload, diff_slice_revisions, encode_rpc_request, extract_and_strip_sync_status,
    index_slice_revisions,
};
use super::runtime::{CompletedHttp, CompletedWsDial, DriverCommand, DriverShared};
use crate::engine_entry::NativeEngineEntry;

const WS_POLL_INTERVAL_MS: u64 = 15;
const MAX_IDLE_TIMER_WAIT_MS: u64 = 500;

pub(crate) struct DriverLoopState {
    pub(crate) ws: Option<NativeWebSocketPort>,
    pub(crate) timers: BTreeMap<u64, Instant>,
    pub(crate) http_workers_active: Arc<AtomicUsize>,
}

impl DriverLoopState {
    fn new() -> Self {
        Self {
            ws: None,
            timers: BTreeMap::new(),
            http_workers_active: Arc::new(AtomicUsize::new(0)),
        }
    }

    fn reset_transport(&mut self) {
        self.timers.clear();
        if let Some(mut ws) = self.ws.take() {
            ws.close(Some(1000), Some("driver_reset"));
        }
    }
}

pub(crate) fn dispatch_engine_callback<Req: tearleads_proto::Message>(
    entry: &Arc<NativeEngineEntry>,
    method: &str,
    req: &Req,
) -> Option<(pb::SyncStatus, Vec<String>)> {
    let list_req = encode_rpc_request(
        "tearleads.engine.v1.EngineSliceService/ListSliceRevisions",
        &pb::ListSliceRevisionsRequest {},
    );
    let call_req = encode_rpc_request(method, req);
    let (before_bytes, resp_bytes, after_bytes) = {
        let Ok(mut inst) = entry.instance.lock() else {
            return None;
        };
        let before = inst.dispatch_raw(&list_req);
        let resp = inst.dispatch_raw(&call_req);
        let after = inst.dispatch_raw(&list_req);
        (before, resp, after)
    };
    let (status, _) = extract_and_strip_sync_status(method, &resp_bytes)?;
    let before_map = decode_rpc_payload::<pb::ListSliceRevisionsResponse>(&before_bytes)
        .map(|r| index_slice_revisions(&r))
        .unwrap_or_default();
    let after_map = decode_rpc_payload::<pb::ListSliceRevisionsResponse>(&after_bytes)
        .map(|r| index_slice_revisions(&r))
        .unwrap_or_default();
    let dirty_slices = diff_slice_revisions(&before_map, &after_map);
    Some((status, dirty_slices))
}

pub(crate) fn apply_callback_status(
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &Arc<PushEventQueue>,
    generation: u64,
    status: &pb::SyncStatus,
    rev_dirty_slices: Vec<String>,
) {
    let mut dirty: BTreeSet<String> = rev_dirty_slices.into_iter().collect();
    let mut follow_up = Vec::new();
    for effect in &status.effects {
        match &effect.effect {
            Some(pb::host_effect::Effect::InvalidateSlices(inv)) => {
                dirty.extend(inv.slice_keys.iter().cloned());
            }
            Some(_) => follow_up.push(effect.clone()),
            None => {}
        }
    }
    if !dirty.is_empty() {
        events.push(NativePushEvent::InvalidateSlices {
            slice_keys: dirty.into_iter().collect(),
        });
    }
    events.push(NativePushEvent::from_sync_status(status));
    if !follow_up.is_empty() {
        execute_effects(state, shared, wake, events, generation, follow_up);
    }
}

fn execute_effects(
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &Arc<PushEventQueue>,
    generation: u64,
    effects: Vec<pb::HostEffect>,
) {
    for effect in effects {
        let Some(inner) = effect.effect else {
            continue;
        };
        match inner {
            pb::host_effect::Effect::SendHttp(http_eff) => {
                spawn_http_effect(state, shared, wake, events, generation, &http_eff);
            }
            pb::host_effect::Effect::ConnectWebSocket(ws_eff) => {
                spawn_ws_dial(state, shared, wake, generation, ws_eff.url.clone());
            }
            pb::host_effect::Effect::SendWebSocket(send_eff) => {
                if let Some(frame) = send_eff.frame.as_ref()
                    && let Some(ws) = state.ws.as_mut()
                {
                    let port_frame = match frame {
                        pb::send_web_socket_effect::Frame::Text(t) => {
                            WebSocketFrame::Text(t.clone())
                        }
                        pb::send_web_socket_effect::Frame::Binary(b) => {
                            WebSocketFrame::Binary(b.clone())
                        }
                    };
                    if let Err(err) = ws.send(port_frame)
                        && !matches!(err, PortError::Busy(_))
                    {
                        state.ws = None;
                        events.push(NativePushEvent::SyncTrace {
                            message: format!("WebSocket send failed: {err}"),
                        });
                    }
                }
            }
            pb::host_effect::Effect::CloseWebSocket(close_eff) => {
                if let Some(mut ws) = state.ws.take() {
                    let code = close_eff.code.and_then(|c| u16::try_from(c).ok());
                    ws.close(code, close_eff.reason.as_deref());
                }
            }
            pb::host_effect::Effect::ScheduleTimer(t) => {
                state.timers.insert(
                    t.timer_id,
                    Instant::now() + Duration::from_millis(t.delay_ms),
                );
            }
            pb::host_effect::Effect::CancelTimer(t) => {
                state.timers.remove(&t.timer_id);
            }
            pb::host_effect::Effect::InvalidateSlices(inv) => {
                if !inv.slice_keys.is_empty() {
                    events.push(NativePushEvent::InvalidateSlices {
                        slice_keys: inv.slice_keys,
                    });
                }
            }
        }
    }
}

fn poll_active_websocket(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &Arc<PushEventQueue>,
    generation: u64,
) {
    let mut incoming_text = Vec::new();
    let mut closed_code: Option<u32> = None;
    let mut close_trace: Option<String> = None;

    if let Some(ws) = state.ws.as_mut() {
        loop {
            match ws.try_recv_frame() {
                Ok(WebSocketPoll::Frame(WebSocketFrame::Text(text))) => incoming_text.push(text),
                Ok(WebSocketPoll::Frame(WebSocketFrame::Binary(_))) => {
                    events.push(NativePushEvent::SyncError {
                        message: "Unexpected binary frame on server-events WebSocket".to_owned(),
                    });
                    ws.close(Some(1003), Some("unsupported_binary_frame"));
                    closed_code = Some(1003);
                    break;
                }
                Ok(WebSocketPoll::Pending) => break,
                Ok(WebSocketPoll::Closed) => {
                    closed_code = Some(1000);
                    close_trace = Some("WebSocket closed (code 1000)".to_owned());
                    break;
                }
                Err(err) => {
                    closed_code = Some(1006);
                    close_trace = Some(format!("WebSocket closed (code 1006): {err}"));
                    break;
                }
            }
        }
    }

    for text in incoming_text {
        if let Some((status, dirty)) = dispatch_engine_callback(
            entry,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsFrame",
            &pb::SyncOnWsFrameRequest { text },
        ) {
            apply_callback_status(state, shared, wake, events, generation, &status, dirty);
        }
    }

    if let Some(code) = closed_code {
        state.ws = None;
        if let Some(trace) = close_trace {
            events.push(NativePushEvent::SyncTrace { message: trace });
        }
        if let Some((status, dirty)) = dispatch_engine_callback(
            entry,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
            &pb::SyncOnWsCloseRequest { code: Some(code) },
        ) {
            apply_callback_status(state, shared, wake, events, generation, &status, dirty);
        }
    }
}

struct DriverBatch {
    shutdown: bool,
    generation: u64,
    ws_generation: u64,
    commands: std::collections::VecDeque<DriverCommand>,
    http_done: std::collections::VecDeque<CompletedHttp>,
    ws_dials: std::collections::VecDeque<CompletedWsDial>,
}

fn wait_for_driver_batch(
    state: &DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
) -> Option<DriverBatch> {
    let mut guard = shared.lock().ok()?;
    if guard.commands.is_empty()
        && guard.completed_http.is_empty()
        && guard.completed_ws_dial.is_empty()
        && !guard.shutdown
    {
        let has_ws = state
            .ws
            .as_ref()
            .is_some_and(|w| w.state() == WebSocketState::Open);
        let next_timer = state.timers.values().min().copied();
        guard = match compute_loop_wait(has_ws, next_timer) {
            Some(dur) if !dur.is_zero() => wake.wait_timeout(guard, dur).ok()?.0,
            Some(_) => guard,
            None => wake.wait(guard).ok()?,
        };
    }
    Some(DriverBatch {
        shutdown: guard.shutdown,
        generation: guard.generation,
        ws_generation: guard.ws_generation,
        commands: std::mem::take(&mut guard.commands),
        http_done: std::mem::take(&mut guard.completed_http),
        ws_dials: std::mem::take(&mut guard.completed_ws_dial),
    })
}

fn handle_ws_dial_result(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &Arc<PushEventQueue>,
    gens: (u64, u64),
    dial: CompletedWsDial,
) {
    let (generation, ws_generation) = gens;
    if dial.generation != generation || dial.ws_generation != ws_generation {
        if let Ok(mut ws) = dial.result {
            ws.close(Some(1000), Some("stale_dial"));
        }
        return;
    }
    match dial.result {
        Ok(ws) => {
            state.ws = Some(ws);
            if let Some((status, dirty)) = dispatch_engine_callback(
                entry,
                "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen",
                &pb::SyncOnWsOpenRequest {},
            ) {
                apply_callback_status(state, shared, wake, events, generation, &status, dirty);
            }
        }
        Err(err) => {
            events.push(NativePushEvent::SyncTrace {
                message: format!("WebSocket open failed: {err}"),
            });
            if let Some((status, dirty)) = dispatch_engine_callback(
                entry,
                "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                &pb::SyncOnWsCloseRequest { code: Some(1006) },
            ) {
                apply_callback_status(state, shared, wake, events, generation, &status, dirty);
            }
        }
    }
}

pub(crate) fn run_driver_loop(
    weak_entry: &Weak<NativeEngineEntry>,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &Arc<PushEventQueue>,
) {
    let mut state = DriverLoopState::new();
    while let Some(batch) = wait_for_driver_batch(&state, shared, wake) {
        if batch.shutdown {
            state.reset_transport();
            break;
        }
        let Some(entry) = weak_entry.upgrade() else {
            state.reset_transport();
            break;
        };
        for cmd in batch.commands {
            match cmd {
                DriverCommand::ResetTransport => state.reset_transport(),
                DriverCommand::ApplyEffects {
                    generation: eff_gen,
                    effects,
                } if eff_gen == batch.generation => {
                    execute_effects(&mut state, shared, wake, events, batch.generation, effects);
                }
                DriverCommand::ApplyEffects { .. } => {}
            }
        }
        for dial in batch.ws_dials {
            handle_ws_dial_result(
                &entry,
                &mut state,
                shared,
                wake,
                events,
                (batch.generation, batch.ws_generation),
                dial,
            );
        }
        for completed in batch.http_done {
            handle_completed_http(&entry, &mut state, shared, wake, events, completed);
        }
        let now = Instant::now();
        let due_timers: Vec<u64> = state
            .timers
            .iter()
            .filter_map(|(&id, &at)| (at <= now).then_some(id))
            .collect();
        for timer_id in due_timers {
            state.timers.remove(&timer_id);
            if let Some((status, dirty)) = dispatch_engine_callback(
                &entry,
                "tearleads.engine.v1.EngineSyncService/SyncOnTimer",
                &pb::SyncOnTimerRequest { timer_id },
            ) {
                apply_callback_status(
                    &mut state,
                    shared,
                    wake,
                    events,
                    batch.generation,
                    &status,
                    dirty,
                );
            }
        }
        if state.ws.is_some() {
            poll_active_websocket(&entry, &mut state, shared, wake, events, batch.generation);
        }
    }
}

fn compute_loop_wait(has_ws: bool, next_timer: Option<Instant>) -> Option<Duration> {
    let now = Instant::now();
    let timer_wait = next_timer.map(|at| {
        at.checked_duration_since(now)
            .unwrap_or(Duration::ZERO)
            .min(Duration::from_millis(MAX_IDLE_TIMER_WAIT_MS))
    });
    match (has_ws, timer_wait) {
        (true, Some(t)) => Some(t.min(Duration::from_millis(WS_POLL_INTERVAL_MS))),
        (true, None) => Some(Duration::from_millis(WS_POLL_INTERVAL_MS)),
        (false, Some(t)) => Some(t),
        (false, None) => None,
    }
}
