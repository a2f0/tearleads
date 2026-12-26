//! Foreground [`super::runtime::NativeSyncDriver`] actor loop:
//! dispatches effect batches, manages the explicit [`WsTransportState`] state
//! machine, fires due timers, and delivers callbacks into the engine only when
//! the driver's generation is still current under `entry.instance.lock()`.

use std::collections::{BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};

use tearleads_client::ports::{WebSocketFrame, WebSocketPort as _};
use tearleads_host::ws_port::WebSocketPoll;
use tearleads_proto::engine::v1 as pb;

use super::events::{NativePushEvent, PushEventQueue};
use super::http::{handle_completed_http, spawn_http_effect};
use super::proto::{
    decode_rpc_payload, diff_slice_revisions, encode_rpc_request, extract_and_strip_sync_status,
    index_slice_revisions,
};
use super::runtime::{CompletedHttp, CompletedWsDial, DriverCommand, DriverShared};
use super::ws_state::{
    DriverLoopState, MAX_WS_FRAMES_PER_POLL, WsTransportState, compute_loop_wait, spawn_ws_dial,
};
use crate::engine_entry::NativeEngineEntry;

const MAX_TIMER_DELAY_MS: u64 = 365 * 24 * 60 * 60 * 1_000;

fn is_generation_current(shared: &Arc<Mutex<DriverShared>>, generation: u64) -> bool {
    shared
        .lock()
        .is_ok_and(|g| !g.shutdown && g.generation == generation)
}

/// Dispatches one engine sync callback while checking under `entry.instance`
/// that `shared` is neither shut down nor moved to a newer generation (and, if
/// provided, that `cancel` was not asserted).
pub(crate) fn dispatch_engine_callback_checked<Req: tearleads_proto::Message>(
    entry: &Arc<NativeEngineEntry>,
    shared: &Arc<Mutex<DriverShared>>,
    expected_generation: u64,
    cancel: Option<&AtomicBool>,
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
        if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return None;
        }
        let still_valid = shared
            .lock()
            .is_ok_and(|g| !g.shutdown && g.generation == expected_generation);
        if !still_valid {
            return None;
        }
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

pub(crate) fn dispatch_engine_callback<Req: tearleads_proto::Message>(
    entry: &Arc<NativeEngineEntry>,
    shared: &Arc<Mutex<DriverShared>>,
    expected_generation: u64,
    method: &str,
    req: &Req,
) -> Option<(pb::SyncStatus, Vec<String>)> {
    dispatch_engine_callback_checked(entry, shared, expected_generation, None, method, req)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_callback_status(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &Arc<PushEventQueue>,
    generation: u64,
    status: &pb::SyncStatus,
    rev_dirty_slices: Vec<String>,
) {
    if !is_generation_current(shared, generation) {
        return;
    }
    let logged_out = status.lifecycle == i32::from(pb::SyncLifecycle::LoggedOut);
    if logged_out {
        state.reset_transport();
        if let Ok(mut guard) = shared.lock()
            && !guard.shutdown
            && guard.generation == generation
        {
            guard.cancel_in_flight_http();
            let _ = guard.bump_ws_generation();
        }
    }
    let mut dirty: BTreeSet<String> = rev_dirty_slices.into_iter().collect();
    let mut follow_up = Vec::new();
    for effect in &status.effects {
        match &effect.effect {
            Some(pb::host_effect::Effect::InvalidateSlices(inv)) => {
                dirty.extend(inv.slice_keys.iter().cloned());
            }
            Some(_) if !logged_out => follow_up.push(effect.clone()),
            _ => {}
        }
    }
    if !dirty.is_empty() {
        events.push(NativePushEvent::InvalidateSlices {
            slice_keys: dirty.into_iter().collect(),
        });
    }
    events.push(NativePushEvent::from_sync_status(status));
    if !follow_up.is_empty() {
        execute_effects(entry, state, shared, wake, events, generation, follow_up);
    }
}

fn execute_effects(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &Arc<PushEventQueue>,
    generation: u64,
    effects: Vec<pb::HostEffect>,
) {
    let mut ws_send_failed = false;
    for effect in effects {
        if !is_generation_current(shared, generation) {
            return;
        }
        let Some(inner) = effect.effect else {
            continue;
        };
        match inner {
            pb::host_effect::Effect::SendHttp(http_eff) => {
                spawn_http_effect(state, shared, wake, events, generation, &http_eff);
            }
            pb::host_effect::Effect::ConnectWebSocket(ws_eff) => {
                ws_send_failed = false;
                spawn_ws_dial(state, shared, wake, generation, ws_eff.url.clone());
            }
            pb::host_effect::Effect::SendWebSocket(send_eff) => {
                if let Some(frame) = send_eff.frame.as_ref()
                    && let Some(ws) = state.ws.open_port_mut()
                {
                    let port_frame = match frame {
                        pb::send_web_socket_effect::Frame::Text(t) => {
                            WebSocketFrame::Text(t.clone())
                        }
                        pb::send_web_socket_effect::Frame::Binary(b) => {
                            WebSocketFrame::Binary(b.clone())
                        }
                    };
                    if let Err(err) = ws.send(port_frame) {
                        let _ = disconnect_ws_and_bump(state, shared, None, None);
                        events.push(NativePushEvent::SyncTrace {
                            message: format!("WebSocket send failed: {err}"),
                        });
                        ws_send_failed = true;
                    }
                }
            }
            pb::host_effect::Effect::CloseWebSocket(close_eff) => {
                ws_send_failed = false;
                let code = close_eff.code.and_then(|c| u16::try_from(c).ok());
                let _ = disconnect_ws_and_bump(state, shared, code, close_eff.reason.as_deref());
            }
            pb::host_effect::Effect::ScheduleTimer(t) => {
                let clamped = Duration::from_millis(t.delay_ms.min(MAX_TIMER_DELAY_MS));
                let deadline = Instant::now()
                    .checked_add(clamped)
                    .unwrap_or_else(Instant::now);
                state.timers.insert(t.timer_id, deadline);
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
    if ws_send_failed
        && let Some((status, dirty)) = dispatch_engine_callback(
            entry,
            shared,
            generation,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
            &pb::SyncOnWsCloseRequest { code: Some(1006) },
        )
    {
        apply_callback_status(
            entry, state, shared, wake, events, generation, &status, dirty,
        );
    }
}

fn disconnect_ws_and_bump(
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    code: Option<u16>,
    reason: Option<&str>,
) -> u64 {
    state.close_socket_local(code, reason);
    shared
        .lock()
        .map_or(0, |mut guard| guard.bump_ws_generation())
}

fn is_ws_gen_current(shared: &Arc<Mutex<DriverShared>>, generation: u64, ws_gen: u64) -> bool {
    shared
        .lock()
        .is_ok_and(|g| !g.shutdown && g.generation == generation && g.ws_generation == ws_gen)
}

fn poll_active_websocket(
    entry: &Arc<NativeEngineEntry>,
    state: &mut DriverLoopState,
    shared: &Arc<Mutex<DriverShared>>,
    wake: &Arc<Condvar>,
    events: &Arc<PushEventQueue>,
    generation: u64,
) {
    let mut expected_ws_gen = shared.lock().map_or(0, |g| g.ws_generation);
    let mut incoming_text = Vec::new();
    let mut closed_code: Option<u32> = None;
    let mut close_trace: Option<String> = None;

    if let Some(ws) = state.ws.open_port_mut() {
        while incoming_text.len() < MAX_WS_FRAMES_PER_POLL {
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

    if closed_code.is_some() {
        expected_ws_gen = disconnect_ws_and_bump(state, shared, None, None);
    }

    for text in incoming_text {
        if !is_ws_gen_current(shared, generation, expected_ws_gen) {
            break;
        }
        if let Some((status, dirty)) = dispatch_engine_callback(
            entry,
            shared,
            generation,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsFrame",
            &pb::SyncOnWsFrameRequest { text },
        ) {
            apply_callback_status(
                entry, state, shared, wake, events, generation, &status, dirty,
            );
        }
    }

    if let Some(code) = closed_code
        && is_ws_gen_current(shared, generation, expected_ws_gen)
    {
        if let Some(trace) = close_trace {
            events.push(NativePushEvent::SyncTrace { message: trace });
        }
        if let Some((status, dirty)) = dispatch_engine_callback(
            entry,
            shared,
            generation,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
            &pb::SyncOnWsCloseRequest { code: Some(code) },
        ) {
            apply_callback_status(
                entry, state, shared, wake, events, generation, &status, dirty,
            );
        }
    }
}

struct DriverBatch {
    shutdown: bool,
    generation: u64,
    commands: VecDeque<DriverCommand>,
    http_done: VecDeque<CompletedHttp>,
    ws_dials: VecDeque<CompletedWsDial>,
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
        let has_ws = state.ws.is_open();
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
    dial: CompletedWsDial,
) {
    let is_live = shared.lock().is_ok_and(|g| {
        !g.shutdown && g.generation == dial.generation && g.ws_generation == dial.ws_generation
    });
    let expecting = matches!(
        state.ws,
        WsTransportState::Dialing { ws_gen } if ws_gen == dial.ws_generation
    );
    if !is_live || !expecting {
        if let Ok(mut ws) = dial.result {
            ws.close(Some(1000), Some("stale_dial"));
        }
        return;
    }
    match dial.result {
        Ok(port) => {
            state.ws = WsTransportState::Open(Box::new(port));
            if let Some((status, dirty)) = dispatch_engine_callback(
                entry,
                shared,
                dial.generation,
                "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen",
                &pb::SyncOnWsOpenRequest {},
            ) {
                apply_callback_status(
                    entry,
                    state,
                    shared,
                    wake,
                    events,
                    dial.generation,
                    &status,
                    dirty,
                );
            }
        }
        Err(err) => {
            state.ws = WsTransportState::Disconnected;
            events.push(NativePushEvent::SyncTrace {
                message: format!("WebSocket open failed: {err}"),
            });
            if let Some((status, dirty)) = dispatch_engine_callback(
                entry,
                shared,
                dial.generation,
                "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                &pb::SyncOnWsCloseRequest { code: Some(1006) },
            ) {
                apply_callback_status(
                    entry,
                    state,
                    shared,
                    wake,
                    events,
                    dial.generation,
                    &status,
                    dirty,
                );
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
                    execute_effects(
                        &entry,
                        &mut state,
                        shared,
                        wake,
                        events,
                        batch.generation,
                        effects,
                    );
                }
                DriverCommand::ApplyEffects { .. } => {}
            }
        }
        for dial in batch.ws_dials {
            handle_ws_dial_result(&entry, &mut state, shared, wake, events, dial);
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
                shared,
                batch.generation,
                "tearleads.engine.v1.EngineSyncService/SyncOnTimer",
                &pb::SyncOnTimerRequest { timer_id },
            ) {
                apply_callback_status(
                    &entry,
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
        if state.ws.is_open() {
            poll_active_websocket(&entry, &mut state, shared, wake, events, batch.generation);
        }
    }
}
