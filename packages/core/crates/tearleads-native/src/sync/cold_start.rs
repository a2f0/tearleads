//! Cold-start headless background sync runner (`mode = "cold_start"`) for
//! iOS `BGAppRefreshTask`/`BGProcessingTask` and Android `WorkManager`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError, WebSocketFrame, WebSocketPort as _};
use tearleads_host::http_port::NativeHttpPort;
use tearleads_host::ws_port::NativeWebSocketPort;
use tearleads_proto::engine::v1 as pb;
use zeroize::Zeroizing;

use super::background::{
    BackgroundSyncOutcome, QUIET_SETTLE_MS, ZeroizingJsonValue, call_proto, encode_result_json,
    has_pending_local_intents, list_revisions, status_is_idle,
};
use super::cold_start_pump::{bootstrap_cold_start, deliver_simple_status, pump_cold_start_events};
use super::handle_mode::BackgroundRunGuard;
use super::http::MAX_CONCURRENT_HTTP_WORKERS;
use super::proto::{build_http_request, diff_slice_revisions, validate_ws_url_for_origin};
use super::runtime::build_http_port;
use super::ws_state::WsTransportState;
use crate::engine_entry::NativeEngineEntry;

const LOOP_POLL_MS: u64 = 15;
const MAX_BG_HTTP_TIMEOUT_MS: u64 = 15_000;
const MAX_BG_WS_TIMEOUT_MS: u64 = 10_000;
const MAX_TIMER_DELAY_MS: u64 = 365 * 24 * 60 * 60 * 1_000;

pub(crate) struct ColdStartParams {
    pub(crate) api_origin: String,
    pub(crate) app_kind: String,
    pub(crate) user_id: String,
    pub(crate) device_id: String,
    pub(crate) auth_token: Zeroizing<String>,
    pub(crate) issued_at_ms: u64,
    pub(crate) credentials_proto: Option<Zeroizing<Vec<u8>>>,
    pub(crate) budget: Duration,
    pub(crate) initial_crawl: bool,
    pub(crate) wait_for_realtime_ack: bool,
}

pub(crate) struct BgHttpDone {
    pub(crate) request_id: u64,
    pub(crate) result: Result<HttpResponse, PortError>,
}

pub(crate) struct BgWsDialDone {
    pub(crate) ws_gen: u64,
    pub(crate) result: Result<NativeWebSocketPort, PortError>,
}

#[derive(Default)]
pub(crate) struct BgInbox {
    pub(crate) http_done: VecDeque<BgHttpDone>,
    pub(crate) ws_done: VecDeque<BgWsDialDone>,
}

pub(crate) struct ColdStartRunner {
    pub(crate) entry: Arc<NativeEngineEntry>,
    api_origin: String,
    http_port: Arc<NativeHttpPort>,
    http_workers_active: Arc<AtomicUsize>,
    ws_timeout: Duration,
    cancel: Arc<AtomicBool>,
    pub(crate) inbox: Arc<Mutex<BgInbox>>,
    wake: Arc<Condvar>,
    pub(crate) ws: WsTransportState,
    pub(crate) ws_gen: u64,
    pub(crate) timers: BTreeMap<u64, Instant>,
    invalidated: BTreeSet<String>,
    pub(crate) http_completed: u64,
    pub(crate) http_errors: u64,
    user_id: String,
    pub(crate) current_token: Zeroizing<String>,
    claimed_renewal_wf_id: Option<u64>,
    renewed_token: Option<Zeroizing<String>>,
    renewed_two_factor_token: Option<Zeroizing<String>>,
    latest_status: pb::SyncStatus,
}

impl ColdStartRunner {
    fn maybe_claim_renewal(&mut self, status: &pb::SyncStatus) {
        let Some(wf_id) = status.renewed_session_workflow_id else {
            return;
        };
        if self.claimed_renewal_wf_id == Some(wf_id) {
            return;
        }
        let req = pb::TakeRemoteWorkflowResultRequest {
            workflow_id: wf_id,
            claim_token: (*self.current_token).clone(),
        };
        let Ok(mut resp) = call_proto::<_, pb::TakeRemoteWorkflowResultResponse>(
            &self.entry,
            "tearleads.engine.v1.EngineRemoteWorkflowService/TakeRemoteWorkflowResult",
            &req,
        ) else {
            return;
        };
        if !resp.found {
            return;
        }
        let Some(data_json) = resp.data_json.take().map(Zeroizing::new) else {
            return;
        };
        let Ok(raw_val) = serde_json::from_str::<Value>(&data_json) else {
            return;
        };
        let parsed = ZeroizingJsonValue(raw_val);
        let Some(obj) = parsed.0.as_object() else {
            return;
        };
        let uid_ok = obj
            .get("userId")
            .and_then(Value::as_str)
            .is_some_and(|uid| uid == self.user_id);
        if !uid_ok {
            return;
        }
        if let Some(new_tok) = obj
            .get("token")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.claimed_renewal_wf_id = Some(wf_id);
            self.current_token = Zeroizing::new(new_tok.to_owned());
            self.renewed_token = Some(Zeroizing::new(new_tok.to_owned()));
            if let Some(tf) = obj
                .get("twoFactorDeviceToken")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.renewed_two_factor_token = Some(Zeroizing::new(tf.to_owned()));
            }
        }
    }

    pub(crate) fn close_ws_and_bump(&mut self, code: Option<u16>, reason: Option<&str>) {
        self.ws_gen = self.ws_gen.saturating_add(1);
        self.ws.close_and_disconnect(code, reason);
    }

    pub(crate) fn apply_status(&mut self, mut status: pb::SyncStatus) {
        self.maybe_claim_renewal(&status);
        let logged_out = status.lifecycle == i32::from(pb::SyncLifecycle::LoggedOut);
        let effects = std::mem::take(&mut status.effects);
        self.latest_status = status;
        if logged_out {
            self.timers.clear();
            self.close_ws_and_bump(Some(1000), Some("logged_out"));
        }
        let mut ws_send_failed = false;
        for effect in effects {
            let Some(inner) = effect.effect else {
                continue;
            };
            if logged_out && !matches!(inner, pb::host_effect::Effect::InvalidateSlices(_)) {
                continue;
            }
            match inner {
                pb::host_effect::Effect::SendHttp(http_eff) => self.spawn_http(&http_eff),
                pb::host_effect::Effect::ConnectWebSocket(ws_eff) => {
                    ws_send_failed = false;
                    self.spawn_ws(ws_eff.url.clone());
                }
                pb::host_effect::Effect::SendWebSocket(send_eff) => {
                    if let Some(frame) = send_eff.frame.as_ref()
                        && let Some(port) = self.ws.open_port_mut()
                    {
                        let port_frame = match frame {
                            pb::send_web_socket_effect::Frame::Text(t) => {
                                WebSocketFrame::Text(t.clone())
                            }
                            pb::send_web_socket_effect::Frame::Binary(b) => {
                                WebSocketFrame::Binary(b.clone())
                            }
                        };
                        if port.send(port_frame).is_err() {
                            self.close_ws_and_bump(None, None);
                            ws_send_failed = true;
                        }
                    }
                }
                pb::host_effect::Effect::CloseWebSocket(close_eff) => {
                    ws_send_failed = false;
                    let code = close_eff.code.and_then(|c| u16::try_from(c).ok());
                    self.close_ws_and_bump(code, close_eff.reason.as_deref());
                }
                pb::host_effect::Effect::ScheduleTimer(t) => {
                    let clamped = Duration::from_millis(t.delay_ms.min(MAX_TIMER_DELAY_MS));
                    let deadline = Instant::now()
                        .checked_add(clamped)
                        .unwrap_or_else(Instant::now);
                    self.timers.insert(t.timer_id, deadline);
                }
                pb::host_effect::Effect::CancelTimer(t) => {
                    self.timers.remove(&t.timer_id);
                }
                pb::host_effect::Effect::InvalidateSlices(inv) => {
                    self.invalidated.extend(inv.slice_keys);
                }
            }
        }
        if ws_send_failed {
            deliver_simple_status(
                self,
                "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                &pb::SyncOnWsCloseRequest { code: Some(1006) },
            );
        }
    }

    fn spawn_http(&self, effect: &pb::SendHttpEffect) {
        let req_id = effect.request_id;
        let (request, max_bytes, _) = match build_http_request(effect) {
            Ok(parts) => parts,
            Err(msg) => {
                if let Ok(mut guard) = self.inbox.lock() {
                    guard.http_done.push_back(BgHttpDone {
                        request_id: req_id,
                        result: Err(PortError::InvalidInput(msg)),
                    });
                    self.wake.notify_all();
                }
                return;
            }
        };
        let active_counter = Arc::clone(&self.http_workers_active);
        if active_counter.fetch_add(1, Ordering::AcqRel) >= MAX_CONCURRENT_HTTP_WORKERS {
            active_counter.fetch_sub(1, Ordering::AcqRel);
            if let Ok(mut guard) = self.inbox.lock() {
                guard.http_done.push_back(BgHttpDone {
                    request_id: req_id,
                    result: Err(PortError::Busy(
                        "Background sync HTTP worker capacity reached.".to_owned(),
                    )),
                });
                self.wake.notify_all();
            }
            return;
        }
        let port = Arc::clone(&self.http_port);
        let cancel = Arc::clone(&self.cancel);
        let inbox = Arc::clone(&self.inbox);
        let wake = Arc::clone(&self.wake);
        let worker_counter = Arc::clone(&active_counter);
        let spawn_res = thread::Builder::new()
            .name(format!("tearleads-bg-http-{req_id}"))
            .spawn(move || {
                let result = port.send_with_max_bytes(&request, max_bytes);
                worker_counter.fetch_sub(1, Ordering::AcqRel);
                if cancel.load(Ordering::Acquire) {
                    return;
                }
                if let Ok(mut guard) = inbox.lock() {
                    guard.http_done.push_back(BgHttpDone {
                        request_id: req_id,
                        result,
                    });
                    wake.notify_all();
                }
            });
        if let Err(err) = spawn_res {
            active_counter.fetch_sub(1, Ordering::AcqRel);
            if let Ok(mut guard) = self.inbox.lock() {
                guard.http_done.push_back(BgHttpDone {
                    request_id: req_id,
                    result: Err(PortError::Network(format!(
                        "Failed to spawn background HTTP thread: {err}"
                    ))),
                });
                self.wake.notify_all();
            }
        }
    }

    fn spawn_ws(&mut self, url: String) {
        self.close_ws_and_bump(Some(1000), Some("reconnect"));
        let ws_gen = self.ws_gen;
        self.ws = WsTransportState::Dialing { ws_gen };
        if let Err(msg) = validate_ws_url_for_origin(&url, &self.api_origin) {
            if let Ok(mut guard) = self.inbox.lock() {
                guard.ws_done.push_back(BgWsDialDone {
                    ws_gen,
                    result: Err(PortError::InvalidInput(msg)),
                });
                self.wake.notify_all();
            }
            return;
        }
        let timeout = self.ws_timeout;
        let cancel = Arc::clone(&self.cancel);
        let inbox = Arc::clone(&self.inbox);
        let wake = Arc::clone(&self.wake);
        let spawn_res = thread::Builder::new()
            .name("tearleads-bg-ws".to_owned())
            .spawn(move || {
                let mut port = NativeWebSocketPort::with_timeout(timeout);
                let result = port.connect(&url).map(|()| port);
                if cancel.load(Ordering::Acquire) {
                    if let Ok(mut open_port) = result {
                        open_port.close(Some(1000), Some("bg_cancelled"));
                    }
                    return;
                }
                if let Ok(mut guard) = inbox.lock() {
                    guard.ws_done.push_back(BgWsDialDone { ws_gen, result });
                    wake.notify_all();
                }
            });
        if let Err(err) = spawn_res
            && let Ok(mut guard) = self.inbox.lock()
        {
            guard.ws_done.push_back(BgWsDialDone {
                ws_gen,
                result: Err(PortError::Network(format!(
                    "Failed to spawn background WebSocket thread: {err}"
                ))),
            });
            self.wake.notify_all();
        }
    }

    fn cleanup(&mut self) {
        self.cancel.store(true, Ordering::Release);
        self.close_ws_and_bump(Some(1000), Some("bg_sync_done"));
        let _ = call_proto::<_, pb::SyncLogoutResponse>(
            &self.entry,
            "tearleads.engine.v1.EngineSyncService/SyncLogout",
            &pb::SyncLogoutRequest {
                revoke_session: Some(false),
            },
        );
    }
}

pub(crate) fn run_cold_start_mode(
    entry: &Arc<NativeEngineEntry>,
    run_guard: &BackgroundRunGuard,
    params: &ColdStartParams,
) -> Result<Vec<u8>, String> {
    let http_timeout = params
        .budget
        .min(Duration::from_millis(MAX_BG_HTTP_TIMEOUT_MS));
    let ws_timeout = params
        .budget
        .min(Duration::from_millis(MAX_BG_WS_TIMEOUT_MS));
    let http_port = build_http_port(&params.api_origin, http_timeout)?;
    let before_revs = list_revisions(entry);
    let wake = Arc::new(Condvar::new());
    run_guard.state.attach_bg_wake(&wake);

    let mut runner = ColdStartRunner {
        entry: Arc::clone(entry),
        api_origin: params.api_origin.clone(),
        http_port,
        http_workers_active: Arc::new(AtomicUsize::new(0)),
        ws_timeout,
        cancel: Arc::clone(&run_guard.cancel),
        inbox: Arc::new(Mutex::new(BgInbox::default())),
        wake,
        ws: WsTransportState::Disconnected,
        ws_gen: 0,
        timers: BTreeMap::new(),
        invalidated: BTreeSet::new(),
        http_completed: 0,
        http_errors: 0,
        user_id: params.user_id.clone(),
        current_token: params.auth_token.clone(),
        claimed_renewal_wf_id: None,
        renewed_token: None,
        renewed_two_factor_token: None,
        latest_status: pb::SyncStatus::default(),
    };

    if run_guard.cancel.load(Ordering::Acquire) {
        return Ok(encode_result_json(
            BackgroundSyncOutcome::Cancelled,
            &BTreeSet::new(),
            0,
            None,
            None,
        ));
    }
    if let Err(err) = bootstrap_cold_start(&mut runner, params) {
        runner.cleanup();
        return Err(err);
    }

    let deadline = Instant::now() + params.budget;
    let outcome = drive_cold_start_loop(
        &mut runner,
        run_guard,
        deadline,
        params.initial_crawl,
        params.wait_for_realtime_ack,
    );
    runner.cleanup();

    let after_revs = list_revisions(entry);
    runner
        .invalidated
        .extend(diff_slice_revisions(&before_revs, &after_revs));

    Ok(encode_result_json(
        outcome,
        &runner.invalidated,
        runner.http_completed,
        runner.renewed_token.as_deref().map(String::as_str),
        runner
            .renewed_two_factor_token
            .as_deref()
            .map(String::as_str),
    ))
}

fn drive_cold_start_loop(
    runner: &mut ColdStartRunner,
    run_guard: &BackgroundRunGuard,
    deadline: Instant,
    initial_crawl: bool,
    wait_for_realtime_ack: bool,
) -> BackgroundSyncOutcome {
    let mut quiet_since: Option<Instant> = None;
    loop {
        if run_guard.cancel.load(Ordering::Acquire) {
            return BackgroundSyncOutcome::Cancelled;
        }
        if Instant::now() >= deadline {
            return if runner.http_completed == 0 && runner.http_errors > 0 {
                BackgroundSyncOutcome::OfflineOrError
            } else {
                BackgroundSyncOutcome::BudgetExhausted
            };
        }
        if pump_cold_start_events(runner) {
            quiet_since = None;
        }
        if runner.latest_status.session_standing == i32::from(pb::SessionStanding::SignInRequired) {
            return BackgroundSyncOutcome::SignInRequired;
        }
        if runner.latest_status.lifecycle != i32::from(pb::SyncLifecycle::Active)
            || !runner.latest_status.authenticated
        {
            return BackgroundSyncOutcome::Cancelled;
        }
        if runner.http_completed == 0
            && runner.http_errors >= 1
            && status_is_idle(&runner.latest_status)
            && !has_imminent_timer(&runner.timers, Duration::from_millis(500))
        {
            return BackgroundSyncOutcome::OfflineOrError;
        }
        let realtime_ready = runner.latest_status.realtime_state
            == i32::from(pb::RealtimeState::Acknowledged)
            && runner.latest_status.tree_ready;
        let crawl_ok = !initial_crawl || runner.latest_status.tree_ready;
        let realtime_satisfied = realtime_ready
            || (!wait_for_realtime_ack
                && runner.http_completed > 0
                && crawl_ok
                && runner.latest_status.last_lane_errors.is_empty());
        if status_is_idle(&runner.latest_status)
            && realtime_satisfied
            && !has_pending_local_intents(&runner.entry)
            && !has_imminent_timer(&runner.timers, Duration::from_millis(QUIET_SETTLE_MS))
        {
            let now = Instant::now();
            let since = *quiet_since.get_or_insert(now);
            if now.duration_since(since) >= Duration::from_millis(QUIET_SETTLE_MS) {
                return BackgroundSyncOutcome::Settled;
            }
        } else {
            quiet_since = None;
        }

        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            continue;
        };
        let step_wait = remaining.min(Duration::from_millis(LOOP_POLL_MS));
        if let Ok(guard) = runner.inbox.lock()
            && guard.http_done.is_empty()
            && guard.ws_done.is_empty()
            && !run_guard.cancel.load(Ordering::Acquire)
        {
            let _ = runner.wake.wait_timeout(guard, step_wait);
        }
    }
}

fn has_imminent_timer(timers: &BTreeMap<u64, Instant>, window: Duration) -> bool {
    let cutoff = Instant::now() + window;
    timers.values().any(|&at| at <= cutoff)
}
