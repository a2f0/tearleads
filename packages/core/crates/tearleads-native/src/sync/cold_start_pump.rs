//! Event pumping helpers (`HTTP`, `WebSocket`, timers) for
//! [`super::cold_start::ColdStartRunner`].

use std::time::Instant;

use tearleads_client::ports::{PortError, WebSocketFrame, WebSocketPort as _, WebSocketState};
use tearleads_host::ws_port::WebSocketPoll;
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;

use super::background::call_proto;
use super::cold_start::{ColdStartParams, ColdStartRunner};
use super::ws_state::{MAX_WS_FRAMES_PER_POLL, WsTransportState};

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
                    response_rejected: matches!(err, PortError::Io(_) | PortError::InvalidInput(_)),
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
