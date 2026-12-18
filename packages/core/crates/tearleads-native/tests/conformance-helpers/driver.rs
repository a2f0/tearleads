//! Minimal black-box 7-effect sync driver (`ureq` HTTP + `tungstenite` WS +
//! timers + slice invalidation) talking solely through C ABI v6 Protobuf RPCs.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{ErrorKind, Read as _};
use std::net::TcpStream;
use std::thread;
use std::time::{Duration, Instant};

use tearleads_proto::engine::v1 as pb;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::conformance_abi::NativeEngineHandle;

pub(crate) struct BlackBoxSyncDriver {
    pub(crate) engine: NativeEngineHandle,
    api_origin: String,
    http: ureq::Agent,
    pub(crate) ws: Option<WebSocket<MaybeTlsStream<TcpStream>>>,
    timers: BTreeMap<u64, Instant>,
    pub(crate) invalidated_slices: BTreeSet<String>,
    pub(crate) observed_effects: BTreeSet<&'static str>,
    observed_workflows: BTreeMap<u64, pb::SyncWorkflowResult>,
    consumed_workflow_ids: BTreeSet<u64>,
}

fn workflow_request_id(wf: &pb::SyncWorkflowResult) -> Option<u64> {
    match &wf.result {
        Some(pb::sync_workflow_result::Result::RemoteWorkflow(r)) => r.request_id,
        Some(pb::sync_workflow_result::Result::DocumentPullPage(r)) => Some(r.request_id),
        Some(pb::sync_workflow_result::Result::PurgeProofFetch(r)) => Some(r.request_id),
        Some(pb::sync_workflow_result::Result::DocumentAttachmentsList(r)) => Some(r.request_id),
        Some(pb::sync_workflow_result::Result::ContainerProjectionsQuery(r)) => Some(r.request_id),
        None => None,
    }
}

fn url_matches_origin(url: &str, expected_origin: &str) -> bool {
    let origin = expected_origin.trim_end_matches('/');
    url == origin
        || url
            .strip_prefix(origin)
            .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('?'))
}

fn apply_headers<B>(
    mut builder: ureq::RequestBuilder<B>,
    headers: &[pb::SyncHttpHeader],
) -> ureq::RequestBuilder<B> {
    for header in headers {
        builder = builder.header(header.name.as_str(), header.value.as_str());
    }
    builder
}

impl BlackBoxSyncDriver {
    pub(crate) fn new(engine: NativeEngineHandle, api_origin: String) -> Self {
        let cfg = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(15)))
            .build();
        Self {
            engine,
            api_origin,
            http: ureq::Agent::new_with_config(cfg),
            ws: None,
            timers: BTreeMap::new(),
            invalidated_slices: BTreeSet::new(),
            observed_effects: BTreeSet::new(),
            observed_workflows: BTreeMap::new(),
            consumed_workflow_ids: BTreeSet::new(),
        }
    }

    pub(crate) fn status(&self) -> pb::SyncStatus {
        let mut resp: pb::GetSyncStatusResponse = self.engine.call(
            "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
            &pb::GetSyncStatusRequest {},
        );
        resp.status.take().expect("SyncStatus")
    }

    fn record_workflow(&mut self, status: &pb::SyncStatus) {
        if let Some(wf) = status.last_workflow_result.as_ref()
            && let Some(id) = workflow_request_id(wf)
            && !self.consumed_workflow_ids.contains(&id)
        {
            self.observed_workflows.insert(id, wf.clone());
        }
    }

    pub(crate) fn run_workflow_status(
        &mut self,
        started: pb::SyncStatus,
        timeout: Duration,
    ) -> pb::SyncWorkflowResult {
        let workflow_id = started
            .active_foreground_workflow_ids
            .iter()
            .rev()
            .copied()
            .find(|id| !self.consumed_workflow_ids.contains(id))
            .or_else(|| {
                started
                    .last_workflow_result
                    .as_ref()
                    .and_then(workflow_request_id)
                    .filter(|id| !self.consumed_workflow_ids.contains(id))
            })
            .expect("initiating workflow response must carry a fresh workflow id");
        self.apply_status(started);
        self.wait_for_workflow(workflow_id, timeout)
    }

    pub(crate) fn apply_status(&mut self, mut status: pb::SyncStatus) -> pb::SyncStatus {
        self.record_workflow(&status);
        let mut queue = std::mem::take(&mut status.effects);
        let mut latest = status;
        while !queue.is_empty() {
            let batch = std::mem::take(&mut queue);
            for effect in batch {
                if let Some(mut next) = self.execute_effect(effect) {
                    self.record_workflow(&next);
                    queue.extend(std::mem::take(&mut next.effects));
                    latest = next;
                }
            }
        }
        latest
    }

    fn deliver_ws_close(&mut self, code: u32) -> Option<pb::SyncStatus> {
        self.ws = None;
        let mut resp: pb::SyncOnWsCloseResponse = self.engine.call(
            "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
            &pb::SyncOnWsCloseRequest { code: Some(code) },
        );
        resp.status.take()
    }

    fn execute_effect(&mut self, mut effect: pb::HostEffect) -> Option<pb::SyncStatus> {
        match effect.effect.take()? {
            pb::host_effect::Effect::SendHttp(http_eff) => {
                self.observed_effects.insert("send_http");
                Some(self.run_http_effect(&http_eff))
            }
            pb::host_effect::Effect::ConnectWebSocket(ws_eff) => {
                self.observed_effects.insert("connect_web_socket");
                self.close_ws();
                let (mut socket, _) = tungstenite::connect(&ws_eff.url).expect("connect WS");
                set_ws_nonblocking(&mut socket);
                self.ws = Some(socket);
                let mut resp: pb::SyncOnWsOpenResponse = self.engine.call(
                    "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen",
                    &pb::SyncOnWsOpenRequest {},
                );
                resp.status.take()
            }
            pb::host_effect::Effect::SendWebSocket(mut send_eff) => {
                self.observed_effects.insert("send_web_socket");
                let frame = send_eff.frame.take()?;
                let Some(sock) = self.ws.as_mut() else {
                    return self.deliver_ws_close(1006);
                };
                let msg = match frame {
                    pb::send_web_socket_effect::Frame::Text(t) => Message::Text(t.into()),
                    pb::send_web_socket_effect::Frame::Binary(b) => Message::Binary(b.into()),
                };
                if let Err(err) = sock.send(msg)
                    && !is_would_block(&err)
                {
                    return self.deliver_ws_close(1006);
                }
                None
            }
            pb::host_effect::Effect::CloseWebSocket(_) => {
                self.observed_effects.insert("close_web_socket");
                let had_ws = self.ws.is_some();
                self.close_ws();
                if had_ws {
                    self.deliver_ws_close(1000)
                } else {
                    None
                }
            }
            pb::host_effect::Effect::ScheduleTimer(t) => {
                self.observed_effects.insert("schedule_timer");
                self.timers.insert(
                    t.timer_id,
                    Instant::now() + Duration::from_millis(t.delay_ms),
                );
                None
            }
            pb::host_effect::Effect::CancelTimer(t) => {
                self.observed_effects.insert("cancel_timer");
                self.timers.remove(&t.timer_id);
                None
            }
            pb::host_effect::Effect::InvalidateSlices(inv) => {
                self.observed_effects.insert("invalidate_slices");
                for key in inv.slice_keys {
                    self.invalidated_slices.insert(key);
                }
                None
            }
        }
    }

    fn dispatch_http(
        &self,
        req: &pb::SendHttpEffect,
    ) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
        let method = pb::SyncHttpMethod::try_from(req.method).expect("valid SyncHttpMethod");
        let body = req.body.as_deref().unwrap_or_default();
        match method {
            pb::SyncHttpMethod::Get => apply_headers(self.http.get(&req.url), &req.headers).call(),
            pb::SyncHttpMethod::Delete if body.is_empty() => {
                apply_headers(self.http.delete(&req.url), &req.headers).call()
            }
            pb::SyncHttpMethod::Delete => {
                apply_headers(self.http.delete(&req.url).force_send_body(), &req.headers).send(body)
            }
            pb::SyncHttpMethod::Post => {
                apply_headers(self.http.post(&req.url), &req.headers).send(body)
            }
            pb::SyncHttpMethod::Put => {
                apply_headers(self.http.put(&req.url), &req.headers).send(body)
            }
            pb::SyncHttpMethod::Patch => {
                apply_headers(self.http.patch(&req.url), &req.headers).send(body)
            }
            pb::SyncHttpMethod::Unspecified => panic!("unspecified HTTP method"),
        }
    }

    fn run_http_effect(&self, req: &pb::SendHttpEffect) -> pb::SyncStatus {
        let has_auth = req
            .headers
            .iter()
            .any(|h| h.name.eq_ignore_ascii_case("authorization"));
        if has_auth && !url_matches_origin(&req.url, &self.api_origin) {
            let mut delivered: pb::SyncDeliverHttpErrorResponse = self.engine.call(
                "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError",
                &pb::SyncDeliverHttpErrorRequest {
                    request_id: req.request_id,
                    message: "Refused cross-origin Authorization header".to_owned(),
                    response_rejected: true,
                },
            );
            return delivered.status.take().expect("SyncStatus");
        }
        match self.dispatch_http(req) {
            Ok(response) => {
                let status_code = u32::from(response.status().as_u16());
                let headers = response
                    .headers()
                    .iter()
                    .filter_map(|(k, v)| {
                        v.to_str().ok().map(|s| pb::SyncHttpHeader {
                            name: k.as_str().to_owned(),
                            value: s.to_owned(),
                        })
                    })
                    .collect();
                let mut resp_body = Vec::new();
                response
                    .into_body()
                    .into_reader()
                    .read_to_end(&mut resp_body)
                    .expect("read HTTP body");
                let mut delivered: pb::SyncDeliverHttpResponseResponse = self.engine.call(
                    "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
                    &pb::SyncDeliverHttpResponseRequest {
                        request_id: req.request_id,
                        status: status_code,
                        headers,
                        body: resp_body,
                    },
                );
                delivered.status.take().expect("SyncStatus")
            }
            Err(err) => {
                let mut delivered: pb::SyncDeliverHttpErrorResponse = self.engine.call(
                    "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError",
                    &pb::SyncDeliverHttpErrorRequest {
                        request_id: req.request_id,
                        message: err.to_string(),
                        response_rejected: false,
                    },
                );
                delivered.status.take().expect("SyncStatus")
            }
        }
    }

    pub(crate) fn poll_ws_and_timers(&mut self) {
        let now = Instant::now();
        let due: Vec<u64> = self
            .timers
            .iter()
            .filter_map(|(&id, &at)| (at <= now).then_some(id))
            .collect();
        for timer_id in due {
            self.timers.remove(&timer_id);
            let mut resp: pb::SyncOnTimerResponse = self.engine.call(
                "tearleads.engine.v1.EngineSyncService/SyncOnTimer",
                &pb::SyncOnTimerRequest { timer_id },
            );
            if let Some(status) = resp.status.take() {
                self.apply_status(status);
            }
        }

        let mut incoming = Vec::new();
        let mut closed_code = None;
        if let Some(sock) = self.ws.as_mut() {
            let _ = sock.flush();
            loop {
                match sock.read() {
                    Ok(Message::Text(text)) => incoming.push(text.to_string()),
                    Ok(Message::Close(frame)) => {
                        closed_code =
                            Some(frame.map_or(1000_u32, |f| u32::from(u16::from(f.code))));
                        break;
                    }
                    Ok(
                        Message::Ping(_)
                        | Message::Pong(_)
                        | Message::Binary(_)
                        | Message::Frame(_),
                    ) => {}
                    Err(err) if is_would_block(&err) => break,
                    Err(_) => {
                        closed_code = Some(1006);
                        break;
                    }
                }
            }
        }
        for text in incoming {
            let mut resp: pb::SyncOnWsFrameResponse = self.engine.call(
                "tearleads.engine.v1.EngineSyncService/SyncOnWsFrame",
                &pb::SyncOnWsFrameRequest { text },
            );
            if let Some(status) = resp.status.take() {
                self.apply_status(status);
            }
        }
        if let Some(code) = closed_code
            && let Some(status) = self.deliver_ws_close(code)
        {
            self.apply_status(status);
        }
    }

    pub(crate) fn wait_for_workflow(
        &mut self,
        workflow_id: u64,
        timeout: Duration,
    ) -> pb::SyncWorkflowResult {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Some(wf) = self.observed_workflows.remove(&workflow_id) {
                self.consumed_workflow_ids.insert(workflow_id);
                return wf;
            }
            self.poll_ws_and_timers();
            thread::sleep(Duration::from_millis(15));
        }
        panic!("timed out waiting for workflow result id={workflow_id}");
    }

    pub(crate) fn wait_for_realtime_ready(&mut self, timeout: Duration) -> pb::SyncStatus {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            self.poll_ws_and_timers();
            let status = self.status();
            if status.realtime_state == i32::from(pb::RealtimeState::Acknowledged)
                && status.tree_ready
            {
                return status;
            }
            thread::sleep(Duration::from_millis(15));
        }
        let status = self.status();
        panic!(
            "timed out waiting for realtime WebSocket acknowledgment (state={}, tree_ready={}, authenticated={}, ws_open={})",
            status.realtime_state,
            status.tree_ready,
            status.authenticated,
            self.ws.is_some()
        );
    }

    fn close_ws(&mut self) {
        if let Some(mut sock) = self.ws.take() {
            let _ = sock.close(None);
        }
    }
}

fn is_would_block(err: &tungstenite::Error) -> bool {
    matches!(err, tungstenite::Error::Io(io) if io.kind() == ErrorKind::WouldBlock)
}

fn set_ws_nonblocking(sock: &mut WebSocket<MaybeTlsStream<TcpStream>>) {
    if let MaybeTlsStream::Plain(tcp) = sock.get_mut() {
        tcp.set_nonblocking(true).expect("set WS nonblocking");
    }
}
