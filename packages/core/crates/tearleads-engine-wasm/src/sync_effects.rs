//! Step-driven Sans-I/O port adapters (`StepHttpPort`, `EffectWebSocketPort`),
//! `HostEffect` JSON encoding, HTTP response decoding, and organization sync
//! pause loading for `tearleads-engine-wasm`.

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError, StoragePort,
    WebSocketFrame, WebSocketPort, WebSocketState,
};
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::containers::{DocumentLaneBatchEntry, ParentLaneBatchEntry};
use tearleads_engine::sync::coordinator::SyncEngine;
use tearleads_engine::sync::document_sync_wire::DocumentPullFrontier;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::step_attach::AttachmentSyncStepMachine;
use tearleads_engine::sync::step_doc::DocumentSyncStepMachine;
use zeroize::Zeroizing;

use crate::remote_tape::{RecordedHttpStep, RemoteWorkflowOpState, http_request_digest};
use crate::sync_intent_lanes::ReplayWorkItem;

/// One admitted container parent lane inside a batched parent-lane page request.
#[derive(Debug)]
pub(crate) struct ParentLaneAdmittedEntry {
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) root_crawl_id: Option<u64>,
    pub(crate) started_refresh_epoch: u64,
    pub(crate) entry: ParentLaneBatchEntry,
}

/// In-flight state for a step-driven batched multi-page container parent-lane crawl.
#[derive(Debug)]
pub(crate) struct ParentLanePageState {
    pub(crate) request_id: u64,
    pub(crate) lanes: Vec<ParentLaneAdmittedEntry>,
}

/// One admitted container document lane inside a batched document-lane page request.
#[derive(Debug)]
pub(crate) struct DocumentLaneAdmittedEntry {
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) entry: DocumentLaneBatchEntry,
}

/// In-flight state for a step-driven batched multi-page container document-lane crawl.
#[derive(Debug)]
pub(crate) struct DocumentLanePageState {
    pub(crate) request_id: u64,
    pub(crate) lanes: Vec<DocumentLaneAdmittedEntry>,
}

/// In-flight state for a step-driven single-document pull page (`POST /documents/{id}/sync`).
#[derive(Debug)]
pub(crate) struct DocumentPullOpState {
    pub(crate) request_id: u64,
    pub(crate) frontier: DocumentPullFrontier,
    pub(crate) cancelled: bool,
}

/// In-flight state for a step-driven document purge proof fetch (`GET /documents/{id}/purge`).
#[derive(Debug)]
pub(crate) struct PurgeProofOpState {
    pub(crate) request_id: u64,
    pub(crate) document_id: String,
    pub(crate) checkpoint_manifest_hash: Option<String>,
}

/// In-flight state for a step-driven container writer projections query.
#[derive(Debug)]
pub(crate) struct ContainerProjectionsOpState {
    pub(crate) request_id: u64,
    pub(crate) container_ids: Vec<String>,
    pub(crate) include_metadata_document: bool,
}

/// In-flight state for a step-driven document attachments list query.
#[derive(Debug)]
pub(crate) struct DocumentAttachmentsOpState {
    pub(crate) request_id: u64,
    pub(crate) document_id: String,
    pub(crate) cancelled: bool,
}

/// In-flight state for a step-driven live `DocumentSync` lane pass.
#[derive(Debug)]
pub(crate) struct DocumentSyncOpState {
    pub(crate) request_id: u64,
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) local_id: String,
    pub(crate) document_id: String,
    pub(crate) machine: DocumentSyncStepMachine,
    pub(crate) cancelled: bool,
}

/// In-flight state for a step-driven live `AttachmentSync` lane pass.
#[derive(Debug)]
pub(crate) struct AttachmentSyncOpState {
    pub(crate) request_id: u64,
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) local_id: String,
    pub(crate) document_id: String,
    pub(crate) machine: AttachmentSyncStepMachine,
    pub(crate) cancelled: bool,
}

/// In-flight state for a tape-driven local-intent replay pass.
#[derive(Debug)]
pub(crate) struct IntentReplayOpState {
    pub(crate) request_id: u64,
    pub(crate) admitted_key: String,
    pub(crate) admitted_token: u64,
    pub(crate) work: ReplayWorkItem,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: String,
    pub(crate) completed: Vec<RecordedHttpStep>,
    pub(crate) rng_tape: Zeroizing<Vec<u8>>,
    pub(crate) pending_request_digest: [u8; 32],
    pub(crate) pending_request_mutating: bool,
    pub(crate) initial_held_citations: Box<HeldProjectionCitations>,
}

/// Closed state of the single in-flight async HTTP operation driven by JS `fetch`.
#[derive(Debug)]
pub(crate) enum PendingHttpOp {
    MintWsTicket { request_id: u64 },
    ParentLanePage(Box<ParentLanePageState>),
    DocumentLanePage(Box<DocumentLanePageState>),
    IntentReplay(Box<IntentReplayOpState>),
    DocumentSync(Box<DocumentSyncOpState>),
    AttachmentSync(Box<AttachmentSyncOpState>),
    DocumentPullPage(Box<DocumentPullOpState>),
    PurgeProofFetch(Box<PurgeProofOpState>),
    ContainerProjectionsQuery(Box<ContainerProjectionsOpState>),
    DocumentAttachmentsList(Box<DocumentAttachmentsOpState>),
    RemoteWorkflow(Box<RemoteWorkflowOpState>),
    Logout { request_id: u64 },
}

impl PendingHttpOp {
    pub(crate) const fn request_id(&self) -> u64 {
        match self {
            Self::MintWsTicket { request_id } | Self::Logout { request_id } => *request_id,
            Self::ParentLanePage(p) => p.request_id,
            Self::DocumentLanePage(d) => d.request_id,
            Self::IntentReplay(i) => i.request_id,
            Self::DocumentSync(d) => d.request_id,
            Self::AttachmentSync(a) => a.request_id,
            Self::DocumentPullPage(p) => p.request_id,
            Self::PurgeProofFetch(p) => p.request_id,
            Self::ContainerProjectionsQuery(q) => q.request_id,
            Self::DocumentAttachmentsList(a) => a.request_id,
            Self::RemoteWorkflow(r) => r.request_id(),
        }
    }
}

/// Hard upper bound on JSON sync HTTP response bodies across the WASM boundary (`16 MiB`).
pub(crate) const MAX_SYNC_HTTP_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Hard upper bound on raw binary attachment-sync HTTP response bodies (`64 MiB`).
pub(crate) const MAX_SYNC_HTTP_BLOB_BODY_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const STEP_HTTP_YIELD_MARKER: &str = "__tearleads_step_http_yield__";

/// Explicit phase state machine for [`StepHttpPort::Tape`].
#[derive(Debug)]
pub(crate) enum TapePhase {
    Replaying { cursor: usize },
    Captured(HttpRequest),
    Diverged,
}

/// Step-driven [`HttpPort`] supporting single-shot capture/replay and
/// multi-step tape replay so `tearleads-engine`'s exact `SyncHttpClient` and
/// `AdminHttpClient` share ONE concrete `HttpPort` monomorphization.
#[derive(Debug)]
pub(crate) enum StepHttpPort {
    Capture {
        captured: Option<HttpRequest>,
    },
    Replay {
        response: Option<Result<HttpResponse, PortError>>,
    },
    Tape {
        completed: Vec<RecordedHttpStep>,
        phase: TapePhase,
    },
}

impl StepHttpPort {
    pub(crate) const fn capture() -> Self {
        Self::Capture { captured: None }
    }

    pub(crate) const fn replay(response: Result<HttpResponse, PortError>) -> Self {
        Self::Replay {
            response: Some(response),
        }
    }

    pub(crate) const fn tape(completed: Vec<RecordedHttpStep>) -> Self {
        Self::Tape {
            completed,
            phase: TapePhase::Replaying { cursor: 0 },
        }
    }

    pub(crate) fn take_captured(self) -> Option<HttpRequest> {
        match self {
            Self::Capture { captured } => captured,
            Self::Tape {
                phase: TapePhase::Captured(req),
                ..
            } => Some(req),
            Self::Tape { .. } | Self::Replay { .. } => None,
        }
    }

    pub(crate) fn into_tape_parts(self) -> (Vec<RecordedHttpStep>, TapePhase) {
        match self {
            Self::Tape { completed, phase } => (completed, phase),
            Self::Capture { captured } => (
                Vec::new(),
                captured.map_or(TapePhase::Replaying { cursor: 0 }, TapePhase::Captured),
            ),
            Self::Replay { .. } => (Vec::new(), TapePhase::Replaying { cursor: 0 }),
        }
    }
}

impl HttpPort for StepHttpPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        match self {
            Self::Capture { captured } => {
                if captured.is_none() {
                    *captured = Some(request.clone());
                }
                Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned()))
            }
            Self::Replay { response } => response.take().unwrap_or_else(|| {
                Err(PortError::Io(
                    "step-driven HTTP replay received unexpected second request".to_owned(),
                ))
            }),
            Self::Tape { completed, phase } => match phase {
                TapePhase::Diverged => Err(PortError::InvalidInput(
                    "remote workflow replay diverged after local state change".to_owned(),
                )),
                TapePhase::Captured(_) => Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned())),
                TapePhase::Replaying { cursor } => {
                    if let Some(entry) = completed.get(*cursor) {
                        if http_request_digest(request) != entry.request_digest {
                            *phase = TapePhase::Diverged;
                            return Err(PortError::InvalidInput(
                                "remote workflow replay diverged: request mismatch after local state change"
                                    .to_owned(),
                            ));
                        }
                        *cursor += 1;
                        return entry.response.clone();
                    }
                    *phase = TapePhase::Captured(request.clone());
                    Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned()))
                }
            },
        }
    }
}

/// Non-blocking [`WebSocketPort`] recording [`HostEffect`] actions for the JS
/// Dedicated Worker to execute on its real `WebSocket` instance.
#[derive(Debug)]
pub(crate) struct EffectWebSocketPort {
    state: WebSocketState,
    effects: Vec<HostEffect>,
}

impl EffectWebSocketPort {
    pub(crate) const fn new(state: WebSocketState) -> Self {
        Self {
            state,
            effects: Vec::new(),
        }
    }

    pub(crate) fn into_parts(self) -> (WebSocketState, Vec<HostEffect>) {
        (self.state, self.effects)
    }
}

impl WebSocketPort for EffectWebSocketPort {
    fn state(&self) -> WebSocketState {
        self.state
    }

    fn connect(&mut self, url: &str) -> Result<(), PortError> {
        self.state = WebSocketState::Connecting;
        self.effects.push(HostEffect::ConnectWebSocket {
            url: url.to_owned(),
        });
        Ok(())
    }

    fn send(&mut self, frame: WebSocketFrame) -> Result<(), PortError> {
        self.effects.push(HostEffect::SendWebSocket { frame });
        Ok(())
    }

    fn close(&mut self, code: Option<u16>, reason: Option<&str>) {
        self.state = WebSocketState::Closed;
        self.effects.push(HostEffect::CloseWebSocket {
            code,
            reason: reason.map(str::to_owned),
        });
    }
}

/// Loads `organization_sync_pauses` and `organization_sync_resume_resets` from
/// SQLite into `engine`, marking pauses read-failed (fail-closed) on any SQL error.
pub(crate) fn load_org_pauses_from_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    engine: &mut SyncEngine,
) {
    match read_org_sync_pause_state(storage) {
        Ok(state) => engine.load_organization_pauses(state.paused, state.resume_resets),
        Err(_) => engine.mark_organization_pauses_read_failed(),
    }
}

const fn http_method_str(method: HttpMethod) -> &'static str {
    match method {
        HttpMethod::Get => "GET",
        HttpMethod::Post => "POST",
        HttpMethod::Put => "PUT",
        HttpMethod::Patch => "PATCH",
        HttpMethod::Delete => "DELETE",
    }
}

/// Serializes emitted [`HostEffect`] items into the worker JSON protocol.
pub(crate) fn encode_host_effects(effects: &[HostEffect]) -> Vec<Value> {
    let mut out = Vec::with_capacity(effects.len());
    for eff in effects {
        let encoded = match eff {
            HostEffect::SendHttp {
                request_id,
                request,
            } => {
                let headers: Vec<Value> = request
                    .headers
                    .iter()
                    .map(|h| json!({ "name": h.name, "value": h.value }))
                    .collect();
                let body_b64 =
                    (!request.body.is_empty()).then(|| encode_canonical_base64(&request.body));
                json!({
                    "type": "sendHttp",
                    "requestId": request_id,
                    "method": http_method_str(request.method),
                    "url": request.url,
                    "headers": headers,
                    "bodyBase64": body_b64,
                })
            }
            HostEffect::ConnectWebSocket { url } => json!({
                "type": "connectWebSocket",
                "url": url,
            }),
            HostEffect::SendWebSocket { frame } => match frame {
                WebSocketFrame::Text(text) => json!({
                    "type": "sendWebSocket",
                    "text": text,
                }),
                WebSocketFrame::Binary(bytes) => json!({
                    "type": "sendWebSocket",
                    "bytesBase64": encode_canonical_base64(bytes),
                }),
            },
            HostEffect::CloseWebSocket { code, reason } => json!({
                "type": "closeWebSocket",
                "code": code,
                "reason": reason,
            }),
            HostEffect::ScheduleTimer { timer_id, delay_ms } => json!({
                "type": "scheduleTimer",
                "timerId": timer_id,
                "delayMs": delay_ms,
            }),
            HostEffect::CancelTimer { timer_id } => json!({
                "type": "cancelTimer",
                "timerId": timer_id,
            }),
            HostEffect::InvalidateSlices { slice_keys } => json!({
                "type": "invalidateSlices",
                "sliceKeys": slice_keys,
            }),
            HostEffect::ExecuteSql { .. }
            | HostEffect::SaveFile { .. }
            | HostEffect::ClearNativeCache { .. } => continue,
        };
        out.push(encoded);
    }
    out
}

/// Decodes an HTTP response delivered by the JS Dedicated Worker `fetch` driver.
///
/// # Errors
/// Returns `("invalid_params", message)` on invalid status, headers, or body.
pub(crate) fn decode_http_response(
    params: &Value,
    max_body_bytes: usize,
) -> Result<HttpResponse, (&'static str, String)> {
    let status_u64 = params
        .get("status")
        .and_then(Value::as_u64)
        .filter(|&s| (100..=599).contains(&s))
        .ok_or_else(|| {
            (
                "invalid_params",
                "HTTP response 'status' must be an integer 100..=599".to_owned(),
            )
        })?;
    let status = u16::try_from(status_u64).unwrap_or(500);
    let mut headers = Vec::new();
    if let Some(raw_headers) = params.get("headers") {
        let Some(arr) = raw_headers.as_array() else {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "HTTP response 'headers' must be an array",
            ));
        };
        for item in arr {
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "HTTP header missing non-empty 'name'".to_owned(),
                    )
                })?;
            let value = item.get("value").and_then(Value::as_str).ok_or_else(|| {
                crate::cmd_errors::err_msg("invalid_params", "HTTP header missing 'value'")
            })?;
            headers.push(HttpHeader {
                name: name.to_owned(),
                value: value.to_owned(),
            });
        }
    }
    let max_b64_len = max_body_bytes.div_ceil(3).saturating_mul(4);
    let body = match params.get("bodyBase64") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::String(s)) if s.is_empty() => Vec::new(),
        Some(Value::String(b64)) => {
            if b64.len() > max_b64_len {
                return Err((
                    "invalid_params",
                    format!("HTTP response body exceeds {max_body_bytes}-byte limit"),
                ));
            }
            let bytes = decode_canonical_base64(b64).ok_or_else(|| {
                (
                    "invalid_params",
                    "HTTP response 'bodyBase64' must be canonical base64".to_owned(),
                )
            })?;
            if bytes.len() > max_body_bytes {
                return Err((
                    "invalid_params",
                    format!("HTTP response body exceeds {max_body_bytes}-byte limit"),
                ));
            }
            bytes
        }
        Some(_) => {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "HTTP response 'bodyBase64' must be string or null",
            ));
        }
    };
    Ok(HttpResponse {
        status,
        headers,
        body,
    })
}
