//! Event pumping helpers (`HTTP`, `WebSocket`, timers) for
//! [`super::cold_start::ColdStartRunner`].

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;
use std::time::Instant;

use tearleads_client::ports::{
    HttpRequest, HttpResponse, PortError, WebSocketFrame, WebSocketPort as _, WebSocketState,
};
use tearleads_host::http_port::NativeHttpPort;
use tearleads_host::ws_port::{NativeWebSocketPort, WebSocketPoll};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;

use super::background::call_proto;
use super::cold_start::{BgHttpDone, BgInbox, BgWsDialDone, ColdStartParams, ColdStartRunner};
use super::http::WorkerCounterGuard;
use super::ws_state::{MAX_WS_FRAMES_PER_POLL, PanicFallback, WsTransportState};

pub(crate) struct BgHttpWorkerJob {
    pub(crate) port: Arc<NativeHttpPort>,
    pub(crate) cancel: Arc<AtomicBool>,
    pub(crate) inbox: Arc<Mutex<BgInbox>>,
    pub(crate) wake: Arc<Condvar>,
    pub(crate) active_counter: Arc<AtomicUsize>,
    pub(crate) request: HttpRequest,
    pub(crate) max_bytes: usize,
    pub(crate) req_id: u64,
}

pub(crate) fn spawn_bg_http_worker(job: BgHttpWorkerJob) {
    let BgHttpWorkerJob {
        port,
        cancel,
        inbox,
        wake,
        active_counter,
        request,
        max_bytes,
        req_id,
    } = job;
    let counter_guard = WorkerCounterGuard(active_counter);
    let err_inbox = Arc::clone(&inbox);
    let err_wake = Arc::clone(&wake);
    let spawn_res = thread::Builder::new()
        .name(format!("tearleads-bg-http-{req_id}"))
        .spawn(move || {
            let (pc, pi, pw) = (Arc::clone(&cancel), Arc::clone(&inbox), Arc::clone(&wake));
            let fallback = PanicFallback::new(move || {
                deliver_bg_http(
                    &pc,
                    &pi,
                    &pw,
                    req_id,
                    Err(PortError::Network(
                        "Background sync HTTP worker thread panicked.".to_owned(),
                    )),
                );
            });
            let counter = counter_guard;
            let result = port.send_with_max_bytes(&request, max_bytes);
            drop(counter);
            fallback.disarm();
            deliver_bg_http(&cancel, &inbox, &wake, req_id, result);
        });
    if let Err(err) = spawn_res
        && let Ok(mut guard) = err_inbox.lock()
    {
        guard.http_done.push_back(BgHttpDone {
            request_id: req_id,
            result: Err(PortError::Network(format!(
                "Failed to spawn background HTTP thread: {err}"
            ))),
        });
        err_wake.notify_all();
    }
}

pub(crate) fn spawn_bg_ws_worker(
    timeout: Duration,
    cancel: Arc<AtomicBool>,
    inbox: Arc<Mutex<BgInbox>>,
    wake: Arc<Condvar>,
    ws_gen: u64,
    url: String,
) {
    let err_inbox = Arc::clone(&inbox);
    let err_wake = Arc::clone(&wake);
    let spawn_res = thread::Builder::new()
        .name("tearleads-bg-ws".to_owned())
        .spawn(move || {
            let (pc, pi, pw) = (Arc::clone(&cancel), Arc::clone(&inbox), Arc::clone(&wake));
            let fallback = PanicFallback::new(move || {
                deliver_bg_ws_dial(
                    &pc,
                    &pi,
                    &pw,
                    ws_gen,
                    Err(PortError::Network(
                        "Background sync WebSocket dial thread panicked.".to_owned(),
                    )),
                );
            });
            let mut port = NativeWebSocketPort::with_timeout(timeout);
            let result = port.connect(&url).map(|()| port);
            fallback.disarm();
            deliver_bg_ws_dial(&cancel, &inbox, &wake, ws_gen, result);
        });
    if let Err(err) = spawn_res
        && let Ok(mut guard) = err_inbox.lock()
    {
        guard.ws_done.push_back(BgWsDialDone {
            ws_gen,
            result: Err(PortError::Network(format!(
                "Failed to spawn background WebSocket thread: {err}"
            ))),
        });
        err_wake.notify_all();
    }
}

pub(crate) fn deliver_bg_http(
    cancel: &AtomicBool,
    inbox: &Mutex<BgInbox>,
    wake: &Condvar,
    request_id: u64,
    result: Result<HttpResponse, PortError>,
) {
    if cancel.load(Ordering::Acquire) {
        return;
    }
    if let Ok(mut guard) = inbox.lock() {
        guard.http_done.push_back(BgHttpDone { request_id, result });
        wake.notify_all();
    }
}

pub(crate) fn deliver_bg_ws_dial(
    cancel: &AtomicBool,
    inbox: &Mutex<BgInbox>,
    wake: &Condvar,
    ws_gen: u64,
    result: Result<NativeWebSocketPort, PortError>,
) {
    if cancel.load(Ordering::Acquire) {
        if let Ok(mut open_port) = result {
            open_port.close(Some(1000), Some("bg_cancelled"));
        }
        return;
    }
    if let Ok(mut guard) = inbox.lock() {
        guard.ws_done.push_back(BgWsDialDone { ws_gen, result });
        wake.notify_all();
    } else if let Ok(mut open_port) = result {
        open_port.close(Some(1000), Some("bg_inbox_poisoned"));
    }
}

pub(crate) fn bootstrap_cold_start(
    runner: &mut ColdStartRunner,
    params: &ColdStartParams,
) -> Result<(), String> {
    let init_resp: pb::SyncInitResponse = call_proto(
        &runner.entry,
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &pb::SyncInitRequest {
            api_origin: params.api_origin.clone(),
            app_kind: Some(params.app_kind.clone()),
            user_id: params.user_id.clone(),
            device_id: params.device_id.clone(),
            transparency_trust_manifest_json: params.transparency_trust_manifest_json.clone(),
            loro_lifetime: None,
        },
    )?;
    if let Some(status) = init_resp.status {
        runner.apply_status(status);
    }
    let sess_resp: pb::SyncSetSessionResponse = call_proto(
        &runner.entry,
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &pb::SyncSetSessionRequest {
            user_id: params.user_id.clone(),
            token: (*runner.current_token).clone(),
            issued_at_ms: params.issued_at_ms,
            login_ws_ticket: None,
        },
    )?;
    if let Some(status) = sess_resp.status {
        runner.apply_status(status);
    }
    if let Some(creds_bytes) = params.credentials_proto.as_ref() {
        let creds_req = pb::SyncInstallCredentialsRequest::decode(creds_bytes.as_slice())
            .map_err(|err| format!("Failed to decode credentialsProtoBase64: {err}"))?;
        let creds_resp: pb::SyncInstallCredentialsResponse = call_proto(
            &runner.entry,
            "tearleads.engine.v1.EngineSyncService/SyncInstallCredentials",
            &creds_req,
        )?;
        if let Some(status) = creds_resp.status {
            runner.apply_status(status);
        }
    }
    if params.initial_crawl {
        let crawl_resp: pb::SyncRequestCrawlResponse = call_proto(
            &runner.entry,
            "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl",
            &pb::SyncRequestCrawlRequest {
                parent_id: None,
                container_id: None,
                reset_backoff: true,
                retry_item_id: None,
            },
        )?;
        if let Some(status) = crawl_resp.status {
            runner.apply_status(status);
        }
    }
    let step_resp: pb::SyncStepResponse = call_proto(
        &runner.entry,
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &pb::SyncStepRequest {},
    )?;
    if let Some(status) = step_resp.status {
        runner.apply_status(status);
    }
    Ok(())
}

fn pump_cold_start_ws_dials(
    runner: &mut ColdStartRunner,
    ws_done: std::collections::VecDeque<super::cold_start::BgWsDialDone>,
) -> bool {
    let mut activity = false;
    for dial in ws_done {
        activity = true;
        let expecting = matches!(
            runner.ws,
            WsTransportState::Dialing { ws_gen } if ws_gen == dial.ws_gen
        );
        if dial.ws_gen != runner.ws_gen || !expecting {
            if let Ok(mut ws) = dial.result {
                ws.close(Some(1000), Some("stale_dial"));
            }
            continue;
        }
        if let Ok(port) = dial.result {
            runner.ws = WsTransportState::Open(Box::new(port));
            if !deliver_simple_status(
                runner,
                "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen",
                &pb::SyncOnWsOpenRequest {},
            ) {
                runner.close_ws_and_bump(Some(1000), Some("ws_open_rejected"));
            }
        } else {
            runner.ws = WsTransportState::Disconnected;
            deliver_simple_status(
                runner,
                "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                &pb::SyncOnWsCloseRequest { code: Some(1006) },
            );
        }
    }
    activity
}

pub(crate) fn pump_cold_start_events(runner: &mut ColdStartRunner) -> bool {
    let (http_done, ws_done) = runner
        .inbox
        .lock()
        .map(|mut g| {
            (
                std::mem::take(&mut g.http_done),
                std::mem::take(&mut g.ws_done),
            )
        })
        .unwrap_or_default();

    let mut activity = pump_cold_start_ws_dials(runner, ws_done);

    for done in http_done {
        activity = true;
        match done.result {
            Ok(resp) => {
                if (200..400).contains(&resp.status) {
                    runner.http_completed = runner.http_completed.saturating_add(1);
                } else {
                    runner.http_errors = runner.http_errors.saturating_add(1);
                }
                let req = pb::SyncDeliverHttpResponseRequest {
                    request_id: done.request_id,
                    status: u32::from(resp.status),
                    headers: resp
                        .headers
                        .into_iter()
                        .map(|h| pb::SyncHttpHeader {
                            name: h.name,
                            value: h.value,
                        })
                        .collect(),
                    body: resp.body,
                };
                deliver_simple_status(
                    runner,
                    "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
                    &req,
                );
            }
            Err(err) => {
                runner.http_errors = runner.http_errors.saturating_add(1);
                let req = pb::SyncDeliverHttpErrorRequest {
                    request_id: done.request_id,
                    message: err.to_string(),
                    response_rejected: matches!(err, PortError::Io(_)),
                };
                deliver_simple_status(
                    runner,
                    "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError",
                    &req,
                );
            }
        }
    }

    let now = Instant::now();
    let due_timers: Vec<u64> = runner
        .timers
        .iter()
        .filter_map(|(&id, &at)| (at <= now).then_some(id))
        .collect();
    for timer_id in due_timers {
        if runner.timers.get(&timer_id).is_none_or(|&at| at > now) {
            continue;
        }
        activity = true;
        runner.timers.remove(&timer_id);
        deliver_simple_status(
            runner,
            "tearleads.engine.v1.EngineSyncService/SyncOnTimer",
            &pb::SyncOnTimerRequest { timer_id },
        );
    }

    activity |= pump_cold_start_ws_frames(runner);
    activity
}

pub(crate) fn deliver_simple_status<Req: tearleads_proto::Message>(
    runner: &mut ColdStartRunner,
    method: &str,
    req: &Req,
) -> bool {
    if let Ok(resp) = call_proto::<Req, pb::SyncStepResponse>(&runner.entry, method, req)
        && let Some(status) = resp.status
    {
        runner.apply_status(status);
        return true;
    }
    false
}

fn pump_cold_start_ws_frames(runner: &mut ColdStartRunner) -> bool {
    let mut expected_ws_gen = runner.ws_gen;
    let mut incoming_text = Vec::new();
    let mut closed_code = None;
    if let Some(port) = runner.ws.open_port_mut()
        && port.state() == WebSocketState::Open
    {
        while incoming_text.len() < MAX_WS_FRAMES_PER_POLL {
            match port.try_recv_frame() {
                Ok(WebSocketPoll::Frame(WebSocketFrame::Text(text))) => incoming_text.push(text),
                Ok(WebSocketPoll::Frame(WebSocketFrame::Binary(_))) => {
                    port.close(Some(1003), Some("unsupported_binary_frame"));
                    closed_code = Some(1003);
                    break;
                }
                Ok(WebSocketPoll::Pending) => break,
                Ok(WebSocketPoll::Closed) => {
                    closed_code = Some(1000);
                    break;
                }
                Err(_) => {
                    closed_code = Some(1006);
                    break;
                }
            }
        }
    }
    let mut activity = false;
    if closed_code.is_some() {
        activity = true;
        runner.close_ws_and_bump(None, None);
        expected_ws_gen = runner.ws_gen;
    }
    for text in incoming_text {
        if runner.ws_gen != expected_ws_gen {
            break;
        }
        activity = true;
        deliver_simple_status(
            runner,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsFrame",
            &pb::SyncOnWsFrameRequest { text },
        );
    }
    if let Some(code) = closed_code
        && runner.ws_gen == expected_ws_gen
    {
        activity = true;
        deliver_simple_status(
            runner,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
            &pb::SyncOnWsCloseRequest { code: Some(code) },
        );
    }
    activity
}
