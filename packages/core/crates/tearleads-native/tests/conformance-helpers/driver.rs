//! Minimal black-box 7-effect sync driver (`ureq` HTTP + `tungstenite` WS +
//! timers + slice invalidation) talking solely through C ABI v6 Protobuf RPCs.

use std::collections::{BTreeMap, BTreeSet};
use std::io::{ErrorKind, Read as _};
use std::net::TcpStream;
use std::thread;
use std::time::{Duration, Instant};

use tearleads_proto::engine::v1::{
    GetSyncStatusRequest, GetSyncStatusResponse, HostEffect, RealtimeState, SendHttpEffect,
    SyncDeliverHttpErrorRequest, SyncDeliverHttpErrorResponse, SyncDeliverHttpResponseRequest,
    SyncDeliverHttpResponseResponse, SyncHttpHeader, SyncHttpMethod, SyncOnTimerRequest,
    SyncOnTimerResponse, SyncOnWsCloseRequest, SyncOnWsCloseResponse, SyncOnWsFrameRequest,
    SyncOnWsFrameResponse, SyncOnWsOpenRequest, SyncOnWsOpenResponse, SyncStatus,
    SyncWorkflowResult, host_effect, send_web_socket_effect,
};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::conformance_abi::NativeEngineHandle;

pub(crate) struct BlackBoxSyncDriver {
    pub(crate) engine: NativeEngineHandle,
    http: ureq::Agent,
    pub(crate) ws: Option<WebSocket<MaybeTlsStream<TcpStream>>>,
    timers: BTreeMap<u64, Instant>,
    pub(crate) invalidated_slices: BTreeSet<String>,
    pub(crate) observed_workflows: Vec<SyncWorkflowResult>,
}

impl BlackBoxSyncDriver {
    pub(crate) fn new(engine: NativeEngineHandle) -> Self {
        let cfg = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(15)))
            .build();
        Self {
            engine,
            http: ureq::Agent::new_with_config(cfg),
            ws: None,
            timers: BTreeMap::new(),
            invalidated_slices: BTreeSet::new(),
            observed_workflows: Vec::new(),
        }
    }

    pub(crate) fn status(&self) -> SyncStatus {
        let mut resp: GetSyncStatusResponse = self.engine.call(
            "tearleads.engine.v1.EngineSyncService/GetSyncStatus",
            &GetSyncStatusRequest {},
        );
        resp.status.take().expect("SyncStatus")
    }

    pub(crate) fn apply_status(&mut self, mut status: SyncStatus) -> SyncStatus {
        if let Some(wf) = status.last_workflow_result.clone() {
            self.observed_workflows.push(wf);
        }
        let mut queue = std::mem::take(&mut status.effects);
        let mut latest = status;
        while !queue.is_empty() {
            let batch = std::mem::take(&mut queue);
            for effect in batch {
                if let Some(mut next) = self.execute_effect(effect) {
                    if let Some(wf) = next.last_workflow_result.clone() {
                        self.observed_workflows.push(wf);
                    }
                    queue.extend(std::mem::take(&mut next.effects));
                    latest = next;
                }
            }
        }
        latest
    }

    fn execute_effect(&mut self, mut effect: HostEffect) -> Option<SyncStatus> {
        match effect.effect.take()? {
            host_effect::Effect::SendHttp(http_eff) => Some(self.run_http_effect(&http_eff)),
            host_effect::Effect::ConnectWebSocket(ws_eff) => {
                self.close_ws();
                let (mut socket, _) = tungstenite::connect(&ws_eff.url).expect("connect WS");
                set_ws_nonblocking(&mut socket);
                self.ws = Some(socket);
                let mut resp: SyncOnWsOpenResponse = self.engine.call(
                    "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen",
                    &SyncOnWsOpenRequest {},
                );
                resp.status.take()
            }
            host_effect::Effect::SendWebSocket(mut send_eff) => {
                if let (Some(sock), Some(frame)) = (self.ws.as_mut(), send_eff.frame.take()) {
                    let msg = match frame {
                        send_web_socket_effect::Frame::Text(t) => Message::Text(t.into()),
                        send_web_socket_effect::Frame::Binary(b) => Message::Binary(b.into()),
                    };
                    if let Err(err) = sock.send(msg)
                        && !is_would_block(&err)
                    {
                        self.ws = None;
                        let mut resp: SyncOnWsCloseResponse = self.engine.call(
                            "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                            &SyncOnWsCloseRequest { code: Some(1006) },
                        );
                        return resp.status.take();
                    }
                }
                None
            }
            host_effect::Effect::CloseWebSocket(_) => {
                let had_ws = self.ws.is_some();
                self.close_ws();
                if had_ws {
                    let mut resp: SyncOnWsCloseResponse = self.engine.call(
                        "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                        &SyncOnWsCloseRequest { code: Some(1000) },
                    );
                    resp.status.take()
                } else {
                    None
                }
            }
            host_effect::Effect::ScheduleTimer(t) => {
                self.timers.insert(
                    t.timer_id,
                    Instant::now() + Duration::from_millis(t.delay_ms),
                );
                None
            }
            host_effect::Effect::CancelTimer(t) => {
                self.timers.remove(&t.timer_id);
                None
            }
            host_effect::Effect::InvalidateSlices(inv) => {
                for key in inv.slice_keys {
                    self.invalidated_slices.insert(key);
                }
                None
            }
        }
    }

    fn dispatch_http(
        &self,
        req: &SendHttpEffect,
    ) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
        let method = SyncHttpMethod::try_from(req.method).expect("valid SyncHttpMethod");
        let body = req.body.as_deref().unwrap_or_default();
        match method {
            SyncHttpMethod::Get => {
                let mut b = self.http.get(&req.url);
                for h in &req.headers {
                    b = b.header(h.name.as_str(), h.value.as_str());
                }
                b.call()
            }
            SyncHttpMethod::Delete => {
                let mut b = self.http.delete(&req.url);
                for h in &req.headers {
                    b = b.header(h.name.as_str(), h.value.as_str());
                }
                b.call()
            }
            SyncHttpMethod::Post => {
                let mut b = self.http.post(&req.url);
                for h in &req.headers {
                    b = b.header(h.name.as_str(), h.value.as_str());
                }
                b.send(body)
            }
            SyncHttpMethod::Put => {
                let mut b = self.http.put(&req.url);
                for h in &req.headers {
                    b = b.header(h.name.as_str(), h.value.as_str());
                }
                b.send(body)
            }
            SyncHttpMethod::Patch => {
                let mut b = self.http.patch(&req.url);
                for h in &req.headers {
                    b = b.header(h.name.as_str(), h.value.as_str());
                }
                b.send(body)
            }
            SyncHttpMethod::Unspecified => panic!("unspecified HTTP method"),
        }
    }

    fn run_http_effect(&self, req: &SendHttpEffect) -> SyncStatus {
        match self.dispatch_http(req) {
            Ok(response) => {
                let status_code = u32::from(response.status().as_u16());
                let headers = response
                    .headers()
                    .iter()
                    .filter_map(|(k, v)| {
                        v.to_str().ok().map(|s| SyncHttpHeader {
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
                let mut delivered: SyncDeliverHttpResponseResponse = self.engine.call(
                    "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse",
                    &SyncDeliverHttpResponseRequest {
                        request_id: req.request_id,
                        status: status_code,
                        headers,
                        body: resp_body,
                    },
                );
                delivered.status.take().expect("SyncStatus")
            }
            Err(err) => {
                let mut delivered: SyncDeliverHttpErrorResponse = self.engine.call(
                    "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError",
                    &SyncDeliverHttpErrorRequest {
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
            let mut resp: SyncOnTimerResponse = self.engine.call(
                "tearleads.engine.v1.EngineSyncService/SyncOnTimer",
                &SyncOnTimerRequest { timer_id },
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
            let mut resp: SyncOnWsFrameResponse = self.engine.call(
                "tearleads.engine.v1.EngineSyncService/SyncOnWsFrame",
                &SyncOnWsFrameRequest { text },
            );
            if let Some(status) = resp.status.take() {
                self.apply_status(status);
            }
        }
        if let Some(code) = closed_code {
            self.ws = None;
            let mut resp: SyncOnWsCloseResponse = self.engine.call(
                "tearleads.engine.v1.EngineSyncService/SyncOnWsClose",
                &SyncOnWsCloseRequest { code: Some(code) },
            );
            if let Some(status) = resp.status.take() {
                self.apply_status(status);
            }
        }
    }

    pub(crate) fn wait_for_workflow(
        &mut self,
        start_idx: usize,
        timeout: Duration,
    ) -> SyncWorkflowResult {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Some(wf) = self.observed_workflows.get(start_idx) {
                return wf.clone();
            }
            self.poll_ws_and_timers();
            thread::sleep(Duration::from_millis(15));
        }
        panic!("timed out waiting for workflow result at index {start_idx}");
    }

    pub(crate) fn wait_for_realtime_ready(&mut self, timeout: Duration) -> SyncStatus {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            self.poll_ws_and_timers();
            let status = self.status();
            if status.realtime_state == i32::from(RealtimeState::Acknowledged) && status.tree_ready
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
