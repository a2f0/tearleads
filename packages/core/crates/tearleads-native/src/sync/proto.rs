//! Pure Protobuf wire-envelope helpers, HTTP body-size limits, 402
//! payment-required inspection, and slice revision diffing for the native Rust
//! sync driver.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpRequest};
use tearleads_proto::Message as _;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::{RpcRequest, RpcResponse, rpc_response};

/// Default response body limit for JSON sync RPCs (`16 MiB`).
pub(crate) const MAX_SYNC_HTTP_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Response body limit for binary blob downloads (`64 MiB`).
pub(crate) const MAX_SYNC_HTTP_BLOB_BODY_BYTES: usize = 64 * 1024 * 1024;

const PULL_BATCH_PATH: &str = "/documents/pulls/query";

/// Wire location of [`pb::SyncStatus`] in a stateful `tearleads.engine.*`
/// Protobuf response message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SyncStatusResponseShape {
    /// Response has `SyncStatus status = 1` as its sole field.
    Field1Status,
    /// `EngineSyncService/SyncInit` (`SyncStatus status = 1; repeated string retained_loro_visible_lifetimes = 2;`).
    SyncInit,
    /// `EngineContainerService/DeleteContainer` (`oneof outcome { ...; SyncStatus remote_sync_status = 2; }`).
    DeleteContainerOutcome,
    /// `EngineContainerService/PurgeContainer`.
    PurgeContainerOutcome,
    /// `EngineContainerService/EmptyTrash`.
    EmptyTrashOutcome,
    /// `EngineDocumentService/PurgeDocument`.
    PurgeDocumentOutcome,
    /// Response does not carry a `SyncStatus`.
    None,
}

/// Classifies an `RpcRequest.method` by whether its response message carries a
/// [`pb::SyncStatus`].
#[must_use]
pub(crate) fn classify_method_sync_shape(method: &str) -> SyncStatusResponseShape {
    match method {
        "tearleads.engine.v1.EngineSyncService/SyncInit" => SyncStatusResponseShape::SyncInit,
        "tearleads.engine.v1.EngineSyncService/SyncSetSession"
        | "tearleads.engine.v1.EngineSyncService/SyncInstallCredentials"
        | "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl"
        | "tearleads.engine.v1.EngineSyncService/SyncRefreshRootLane"
        | "tearleads.engine.v1.EngineSyncService/SyncRequestDocumentSync"
        | "tearleads.engine.v1.EngineSyncService/SyncRequestAttachmentSync"
        | "tearleads.engine.v1.EngineSyncService/SyncWantGroupNames"
        | "tearleads.engine.v1.EngineSyncService/SyncSetOnline"
        | "tearleads.engine.v1.EngineSyncService/GetSyncStatus"
        | "tearleads.engine.v1.EngineSyncService/SyncStep"
        | "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpResponse"
        | "tearleads.engine.v1.EngineSyncService/SyncDeliverHttpError"
        | "tearleads.engine.v1.EngineSyncService/SyncOnWsOpen"
        | "tearleads.engine.v1.EngineSyncService/SyncOnWsFrame"
        | "tearleads.engine.v1.EngineSyncService/SyncOnWsClose"
        | "tearleads.engine.v1.EngineSyncService/SyncOnTimer"
        | "tearleads.engine.v1.EngineSyncService/SyncLogout"
        | "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation"
        | "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow"
        | "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow"
        | "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteRootAdmin" => {
            SyncStatusResponseShape::Field1Status
        }
        #[cfg(feature = "billing")]
        "tearleads.engine.billing.v1.EngineBillingService/RemoteBillingWorkflow"
        | "tearleads.engine.billing.v1.EngineBillingService/RemoteRootBillingAdmin" => {
            SyncStatusResponseShape::Field1Status
        }
        "tearleads.engine.v1.EngineContainerService/DeleteContainer" => {
            SyncStatusResponseShape::DeleteContainerOutcome
        }
        "tearleads.engine.v1.EngineContainerService/PurgeContainer" => {
            SyncStatusResponseShape::PurgeContainerOutcome
        }
        "tearleads.engine.v1.EngineContainerService/EmptyTrash" => {
            SyncStatusResponseShape::EmptyTrashOutcome
        }
        "tearleads.engine.v1.EngineDocumentService/PurgeDocument" => {
            SyncStatusResponseShape::PurgeDocumentOutcome
        }
        _ => SyncStatusResponseShape::None,
    }
}

/// Decodes a request envelope enough to inspect `(method, payload)`.
pub(crate) fn decode_rpc_request(request_bytes: &[u8]) -> Option<RpcRequest> {
    RpcRequest::decode(request_bytes).ok()
}

fn read_proto_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut out = 0_u64;
    for shift in (0_u32..64).step_by(7) {
        let byte = *buf.get(*pos)?;
        *pos += 1;
        out |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Some(out);
        }
    }
    None
}

/// Zero-copy scan for field 1 (`string method`) in a serialized `RpcRequest`,
/// avoiding copying megabyte-scale `payload` fields on non-sync RPCs.
pub(crate) fn peek_rpc_method(bytes: &[u8]) -> Option<&str> {
    let mut pos = 0;
    let mut last_method: Option<&str> = None;
    while pos < bytes.len() {
        let key = read_proto_varint(bytes, &mut pos)?;
        let field_num = key >> 3;
        let wire_type = key & 0x7;
        match wire_type {
            0 => {
                let _ = read_proto_varint(bytes, &mut pos)?;
            }
            1 => pos = pos.checked_add(8).filter(|&end| end <= bytes.len())?,
            2 => {
                let len = usize::try_from(read_proto_varint(bytes, &mut pos)?).ok()?;
                let end = pos.checked_add(len).filter(|&end| end <= bytes.len())?;
                if field_num == 1 {
                    last_method = std::str::from_utf8(bytes.get(pos..end)?).ok();
                }
                pos = end;
            }
            5 => pos = pos.checked_add(4).filter(|&end| end <= bytes.len())?,
            _ => return None,
        }
    }
    last_method
}

/// Encodes one `tearleads.core.v1.RpcRequest` envelope for `method` and `req`.
pub(crate) fn encode_rpc_request<M: tearleads_proto::Message>(method: &str, req: &M) -> Vec<u8> {
    RpcRequest {
        method: method.to_owned(),
        payload: req.encode_to_vec(),
    }
    .encode_to_vec()
}

/// Returns `true` when `response_bytes` decodes to a non-error
/// `RpcResponse::Payload`.
#[must_use]
pub(crate) fn is_rpc_response_ok(response_bytes: &[u8]) -> bool {
    RpcResponse::decode(response_bytes)
        .is_ok_and(|env| matches!(env.result, Some(rpc_response::Result::Payload(_))))
}

/// Decodes the payload of a successful `tearleads.core.v1.RpcResponse`.
pub(crate) fn decode_rpc_payload<M: tearleads_proto::Message + Default>(
    response_bytes: &[u8],
) -> Result<M, String> {
    let mut envelope = RpcResponse::decode(response_bytes)
        .map_err(|err| format!("Failed to decode RpcResponse: {err}"))?;
    match envelope.result.take() {
        Some(rpc_response::Result::Payload(bytes)) => {
            M::decode(bytes.as_slice()).map_err(|err| format!("Failed to decode payload: {err}"))
        }
        Some(rpc_response::Result::Error(err)) => Err(err.message),
        None => Err("Empty RpcResponse envelope.".to_owned()),
    }
}

macro_rules! strip_field1_status {
    ($payload:expr, $resp_ty:ty) => {{
        let mut msg = <$resp_ty>::decode($payload.as_slice()).ok()?;
        let status = msg.status.as_mut()?;
        let original = status.clone();
        status.effects.clear();
        (original, msg.encode_to_vec())
    }};
}

macro_rules! strip_outcome_status {
    ($payload:expr, $resp_ty:ty, $variant:path) => {{
        let mut msg = <$resp_ty>::decode($payload.as_slice()).ok()?;
        let Some($variant(status)) = msg.outcome.as_mut() else {
            return None;
        };
        let original = status.clone();
        status.effects.clear();
        (original, msg.encode_to_vec())
    }};
}

/// Extracts `SyncStatus` (with its emitted `effects`) from `response_bytes`
/// when `method` carries one, and returns `(original_status, stripped_rpc_response_bytes)`
/// where `effects` has been cleared in the returned wire bytes so callers never
/// execute effects already claimed by the native Rust driver.
pub(crate) fn extract_and_strip_sync_status(
    method: &str,
    response_bytes: &[u8],
) -> Option<(pb::SyncStatus, Vec<u8>)> {
    let shape = classify_method_sync_shape(method);
    if shape == SyncStatusResponseShape::None {
        return None;
    }
    let mut envelope = RpcResponse::decode(response_bytes).ok()?;
    let Some(rpc_response::Result::Payload(payload)) = envelope.result.take() else {
        return None;
    };

    let (original, stripped_payload) = match shape {
        SyncStatusResponseShape::Field1Status => {
            strip_field1_status!(payload, pb::SyncStepResponse)
        }
        SyncStatusResponseShape::SyncInit => {
            strip_field1_status!(payload, pb::SyncInitResponse)
        }
        SyncStatusResponseShape::DeleteContainerOutcome => strip_outcome_status!(
            payload,
            pb::DeleteContainerResponse,
            pb::delete_container_response::Outcome::RemoteSyncStatus
        ),
        SyncStatusResponseShape::PurgeContainerOutcome => strip_outcome_status!(
            payload,
            pb::PurgeContainerResponse,
            pb::purge_container_response::Outcome::RemoteSyncStatus
        ),
        SyncStatusResponseShape::EmptyTrashOutcome => strip_outcome_status!(
            payload,
            pb::EmptyTrashResponse,
            pb::empty_trash_response::Outcome::RemoteSyncStatus
        ),
        SyncStatusResponseShape::PurgeDocumentOutcome => strip_outcome_status!(
            payload,
            pb::PurgeDocumentResponse,
            pb::purge_document_response::Outcome::RemoteSyncStatus
        ),
        SyncStatusResponseShape::None => return None,
    };

    let stripped_envelope = RpcResponse {
        result: Some(rpc_response::Result::Payload(stripped_payload)),
    }
    .encode_to_vec();
    Some((original, stripped_envelope))
}

/// Extracts `api_origin` from a `SyncInitRequest` payload.
pub(crate) fn parse_sync_init_origin(payload: &[u8]) -> Option<String> {
    let req = pb::SyncInitRequest::decode(payload).ok()?;
    let trimmed = req.api_origin.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Extracts `online` from a `SyncSetOnlineRequest` payload.
pub(crate) fn parse_sync_set_online(payload: &[u8]) -> Option<bool> {
    pb::SyncSetOnlineRequest::decode(payload)
        .ok()
        .map(|req| req.online)
}

/// Converts a Protobuf [`pb::SendHttpEffect`] into a [`HttpRequest`],
/// per-request body limit, and uppercase HTTP method label.
pub(crate) fn build_http_request(
    effect: &pb::SendHttpEffect,
) -> Result<(HttpRequest, usize, &'static str), String> {
    let proto_method = pb::SyncHttpMethod::try_from(effect.method)
        .map_err(|_| format!("Invalid SyncHttpMethod value {}", effect.method))?;
    let (method, method_label) = match proto_method {
        pb::SyncHttpMethod::Get => (HttpMethod::Get, "GET"),
        pb::SyncHttpMethod::Post => (HttpMethod::Post, "POST"),
        pb::SyncHttpMethod::Put => (HttpMethod::Put, "PUT"),
        pb::SyncHttpMethod::Patch => (HttpMethod::Patch, "PATCH"),
        pb::SyncHttpMethod::Delete => (HttpMethod::Delete, "DELETE"),
        pb::SyncHttpMethod::Unspecified => {
            return Err("Unspecified SyncHttpMethod in SendHttpEffect.".to_owned());
        }
    };
    let headers: Vec<HttpHeader> = effect
        .headers
        .iter()
        .map(|h| HttpHeader {
            name: h.name.clone(),
            value: h.value.clone(),
        })
        .collect();
    let max_bytes = max_sync_http_body_bytes(method, &headers);
    let body = effect.body.clone().unwrap_or_default();
    Ok((
        HttpRequest {
            method,
            url: effect.url.clone(),
            headers,
            body,
        },
        max_bytes,
        method_label,
    ))
}

/// Returns the bounded response size cap for a sync HTTP request, mirroring
/// `coLocatedRustSyncHttp.ts`.
#[must_use]
pub(crate) fn max_sync_http_body_bytes(method: HttpMethod, headers: &[HttpHeader]) -> usize {
    if method != HttpMethod::Get {
        return MAX_SYNC_HTTP_BODY_BYTES;
    }
    let wants_json = headers.iter().any(|h| {
        h.name.eq_ignore_ascii_case("accept")
            && h.value.to_ascii_lowercase().contains("application/json")
    });
    if wants_json {
        MAX_SYNC_HTTP_BODY_BYTES
    } else {
        MAX_SYNC_HTTP_BLOB_BODY_BYTES
    }
}

/// Extracts the `server-timing` header value, if present.
#[must_use]
pub(crate) fn extract_server_timing(headers: &[HttpHeader]) -> Option<String> {
    headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("server-timing"))
        .map(|h| h.value.clone())
        .filter(|v| !v.is_empty())
}

fn read_org_id_field(value: &Value) -> Option<&str> {
    value
        .as_object()?
        .get("organizationId")?
        .as_str()
        .filter(|id| !id.is_empty())
}

fn is_pull_batch_response(method: HttpMethod, url: &str, status: u16) -> bool {
    status == 200 && method == HttpMethod::Post && url.ends_with(PULL_BATCH_PATH)
}

/// Detects organizations refused with HTTP 402 (either directly or inside a
/// batched `/documents/pulls/query` response), mirroring
/// `coLocatedRustPaymentRequired.ts`.
#[must_use]
pub(crate) fn organizations_refused_for_payment(
    method: HttpMethod,
    url: &str,
    status: u16,
    body: &[u8],
) -> Vec<String> {
    if status == 402 {
        return serde_json::from_slice::<Value>(body)
            .ok()
            .and_then(|val| read_org_id_field(&val).map(str::to_owned))
            .into_iter()
            .collect();
    }
    if !is_pull_batch_response(method, url, status) {
        return Vec::new();
    }
    let Ok(text) = std::str::from_utf8(body) else {
        return Vec::new();
    };
    if !text.contains("402") {
        return Vec::new();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let Some(results) = parsed
        .as_object()
        .and_then(|o| o.get("results"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for item in results {
        let Some(failure) = item
            .as_object()
            .and_then(|o| o.get("failure"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        if failure.get("status").and_then(Value::as_u64) != Some(402) {
            continue;
        }
        if let Some(org_id) = failure.get("body").and_then(read_org_id_field)
            && seen.insert(org_id.to_owned())
        {
            out.push(org_id.to_owned());
        }
    }
    out
}

/// Indexes `ListSliceRevisionsResponse` into a deterministic `slice -> revision` map.
#[must_use]
pub(crate) fn index_slice_revisions(
    resp: &pb::ListSliceRevisionsResponse,
) -> BTreeMap<String, u64> {
    resp.revisions
        .iter()
        .map(|entry| (entry.slice.clone(), entry.revision))
        .collect()
}

fn normalize_authority(authority: &str, default_port: u16) -> String {
    let lower = authority.to_ascii_lowercase();
    let suffix = format!(":{default_port}");
    if let Some(stripped) = lower.strip_suffix(&suffix)
        && (stripped.ends_with(']') || !stripped.contains(':'))
    {
        return stripped.to_owned();
    }
    lower
}

/// Verifies `ws_url` matches the pinned `api_origin` (`http` -> `ws`,
/// `https` -> `wss`, exact host and effective port) so one-time WebSocket
/// tickets cannot be dialed against an unpinned or cross-origin endpoint.
pub(crate) fn validate_ws_url_for_origin(ws_url: &str, api_origin: &str) -> Result<(), String> {
    let normalized_api =
        tearleads_host::targets::validate_api_origin(api_origin).map_err(|e| e.to_string())?;
    let (api_scheme, api_auth) = normalized_api
        .split_once("://")
        .ok_or_else(|| "Pinned api_origin missing scheme.".to_owned())?;
    let expected_ws_scheme = match api_scheme {
        "https" => "wss",
        "http" => "ws",
        other => return Err(format!("Unsupported pinned API scheme '{other}'.")),
    };
    let (ws_origin, _) =
        tearleads_host::targets::extract_url_origin(ws_url).map_err(|e| e.to_string())?;
    let (ws_scheme, ws_auth) = ws_origin
        .split_once("://")
        .ok_or_else(|| "WebSocket URL missing scheme.".to_owned())?;
    if ws_scheme != expected_ws_scheme {
        return Err(format!(
            "WebSocket scheme '{ws_scheme}' does not match pinned origin '{normalized_api}'."
        ));
    }
    let default_port = if expected_ws_scheme == "wss" { 443 } else { 80 };
    if normalize_authority(ws_auth, default_port) != normalize_authority(api_auth, default_port) {
        return Err(format!(
            "WebSocket origin '{ws_origin}' does not match pinned API origin '{normalized_api}'."
        ));
    }
    Ok(())
}

/// Computes the sorted list of slice names whose revision increased between
/// `before` and `after`.
#[must_use]
pub(crate) fn diff_slice_revisions(
    before: &BTreeMap<String, u64>,
    after: &BTreeMap<String, u64>,
) -> Vec<String> {
    let mut changed = Vec::new();
    for (slice, &rev) in after {
        if before.get(slice).copied().unwrap_or(0) != rev {
            changed.push(slice.clone());
        }
    }
    changed
}
