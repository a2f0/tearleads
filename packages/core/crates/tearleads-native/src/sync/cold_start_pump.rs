//! Event pumping helpers (`HTTP`, `WebSocket`, timers) for
//! [`super::cold_start::ColdStartRunner`].

use std::time::Instant;

use tearleads_client::ports::{PortError, WebSocketFrame, WebSocketPort as _, WebSocketState};
use tearleads_host::ws_port::WebSocketPoll;
use tearleads_proto::engine::v1 as pb;

use super::background::call_proto;
use super::cold_start::ColdStartRunner;

pub(crate) fn pump_cold_start_events(runner: &mut ColdStartRunner) -> bool {
    let mut activity = false;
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

    for dial in ws_done {
        activity = true;
        if dial.ws_gen != runner.ws_gen {
            if let Ok(mut ws) = dial.result {
                ws.close(Some(1000), Some("stale_dial"));
            }
            continue;
        }
        match dial.result {
            Ok(ws) => {
                runner.ws = Some(ws);
                deliver_simple_status(
                    runner,
                    "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen",
                    &pb::SyncOnWsOpenRequest {},
                );
            }
            Err(_) => {
                deliver_simple_status(
                    runner,
                    "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                    &pb::SyncOnWsCloseRequest { code: Some(1006) },
                );
            }
        }
    }

    for done in http_done {
        activity = true;
        match done.result {
            Ok(resp) => {
                runner.http_completed = runner.http_completed.saturating_add(1);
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

fn deliver_simple_status<Req: tearleads_proto::Message>(
    runner: &mut ColdStartRunner,
    method: &str,
    req: &Req,
) {
    if let Ok(resp) = call_proto::<Req, pb::SyncStepResponse>(&runner.entry, method, req)
        && let Some(status) = resp.status
    {
        runner.apply_status(status);
    }
}

fn pump_cold_start_ws_frames(runner: &mut ColdStartRunner) -> bool {
    let mut incoming_text = Vec::new();
    let mut closed_code = None;
    if let Some(ws) = runner.ws.as_mut()
        && ws.state() == WebSocketState::Open
    {
        loop {
            match ws.try_recv_frame() {
                Ok(WebSocketPoll::Frame(WebSocketFrame::Text(text))) => incoming_text.push(text),
                Ok(WebSocketPoll::Frame(WebSocketFrame::Binary(_))) => {
                    ws.close(Some(1003), Some("unsupported_binary_frame"));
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
    for text in incoming_text {
        activity = true;
        deliver_simple_status(
            runner,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsFrame",
            &pb::SyncOnWsFrameRequest { text },
        );
    }
    if let Some(code) = closed_code {
        activity = true;
        runner.ws = None;
        deliver_simple_status(
            runner,
            "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
            &pb::SyncOnWsCloseRequest { code: Some(code) },
        );
    }
    activity
}
