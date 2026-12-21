//! Typed Protobuf encoder for `tearleads.engine.v1.SyncStatus`,
//! `HostEffect` (raw binary HTTP/WebSocket payloads with zero base64), and
//! `SyncWorkflowResult`.

use serde_json::Value;
use tearleads_client::execution::HostEffect as ClientHostEffect;
use tearleads_client::ports::{HttpMethod, WebSocketFrame};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::realtime::RealtimeConnectionState;
use tearleads_proto::engine::v1::SessionStanding as ProtoSessionStanding;
use tearleads_proto::engine::v1::{
    CancelTimerEffect, CloseWebSocketEffect, ConnectWebSocketEffect, ContainerProjectionEntry,
    ContainerProjectionFailure, ContainerProjectionResultItem,
    ContainerProjectionsQueryWorkflowResult, DocumentAttachmentsListWorkflowResult,
    DocumentPullPageSummary, DocumentPullPageWorkflowResult, DocumentPullResponse,
    HostEffect as ProtoHostEffect, InvalidateSlicesEffect, OrganizationMembershipSummary,
    PendingDocumentSync, PurgeProofFetchWorkflowResult, RealtimeState, RemoteWorkflowKind,
    RemoteWorkflowResult, ScheduleTimerEffect, SendHttpEffect, SendWebSocketEffect, SyncHttpHeader,
    SyncHttpMethod, SyncLifecycle, SyncStatus, SyncWorkflowResult,
    container_projection_result_item, host_effect, send_web_socket_effect, sync_workflow_result,
};

use crate::session_renewal::SessionStanding;
use crate::sync_runtime::WasmSyncRuntime;

fn encode_http_method(method: HttpMethod) -> i32 {
    let proto = match method {
        HttpMethod::Get => SyncHttpMethod::Get,
        HttpMethod::Post => SyncHttpMethod::Post,
        HttpMethod::Put => SyncHttpMethod::Put,
        HttpMethod::Patch => SyncHttpMethod::Patch,
        HttpMethod::Delete => SyncHttpMethod::Delete,
    };
    proto.into()
}

fn encode_host_effect(effect: &ClientHostEffect) -> Option<ProtoHostEffect> {
    let inner = match effect {
        ClientHostEffect::SendHttp {
            request_id,
            request,
        } => host_effect::Effect::SendHttp(SendHttpEffect {
            request_id: *request_id,
            method: encode_http_method(request.method),
            url: request.url.clone(),
            headers: request
                .headers
                .iter()
                .map(|h| SyncHttpHeader {
                    name: h.name.clone(),
                    value: h.value.clone(),
                })
                .collect(),
            body: (!request.body.is_empty()).then(|| request.body.clone()),
        }),
        ClientHostEffect::ConnectWebSocket { url } => {
            host_effect::Effect::ConnectWebSocket(ConnectWebSocketEffect { url: url.clone() })
        }
        ClientHostEffect::SendWebSocket { frame } => {
            let wire_frame = match frame {
                WebSocketFrame::Text(text) => send_web_socket_effect::Frame::Text(text.clone()),
                WebSocketFrame::Binary(bytes) => {
                    send_web_socket_effect::Frame::Binary(bytes.clone())
                }
            };
            host_effect::Effect::SendWebSocket(SendWebSocketEffect {
                frame: Some(wire_frame),
            })
        }
        ClientHostEffect::CloseWebSocket { code, reason } => {
            host_effect::Effect::CloseWebSocket(CloseWebSocketEffect {
                code: code.map(u32::from),
                reason: reason.clone(),
            })
        }
        ClientHostEffect::ScheduleTimer { timer_id, delay_ms } => {
            host_effect::Effect::ScheduleTimer(ScheduleTimerEffect {
                timer_id: *timer_id,
                delay_ms: *delay_ms,
            })
        }
        ClientHostEffect::CancelTimer { timer_id } => {
            host_effect::Effect::CancelTimer(CancelTimerEffect {
                timer_id: *timer_id,
            })
        }
        ClientHostEffect::InvalidateSlices { slice_keys } => {
            host_effect::Effect::InvalidateSlices(InvalidateSlicesEffect {
                slice_keys: slice_keys.clone(),
            })
        }
        ClientHostEffect::ExecuteSql { .. }
        | ClientHostEffect::SaveFile { .. }
        | ClientHostEffect::ClearNativeCache { .. } => return None,
    };
    Some(ProtoHostEffect {
        effect: Some(inner),
    })
}

fn val_str(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn val_u64(v: &Value, key: &str) -> Option<u64> {
    v.get(key).and_then(Value::as_u64)
}

fn val_u32(v: &Value, key: &str) -> Option<u32> {
    val_u64(v, key).and_then(|n| u32::try_from(n).ok())
}

fn val_bool(v: &Value, key: &str) -> Option<bool> {
    v.get(key).and_then(Value::as_bool)
}

fn val_json(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".to_owned())
}

fn encode_projection_failure(raw: &Value) -> ContainerProjectionFailure {
    ContainerProjectionFailure {
        status: val_u32(raw, "status").unwrap_or(0),
        code: val_str(raw, "code").unwrap_or_default(),
        error: val_str(raw, "error").unwrap_or_default(),
    }
}

fn encode_projection_item(raw: &Value) -> Option<ContainerProjectionResultItem> {
    let container_id = val_str(raw, "containerId")?;
    let item = match raw.get("kind").and_then(Value::as_str)? {
        "projection" => {
            let projection_json = raw.get("projection").map(val_json).unwrap_or_default();
            let metadata_document_json = raw
                .get("metadataDocument")
                .filter(|v| !v.is_null())
                .map(val_json);
            let metadata_document_failure = raw
                .get("metadataDocumentFailure")
                .filter(|v| !v.is_null())
                .map(encode_projection_failure);
            container_projection_result_item::Item::Projection(ContainerProjectionEntry {
                projection_json,
                metadata_document_json,
                metadata_document_failure,
            })
        }
        "failure" => {
            let failure = raw
                .get("failure")
                .map(encode_projection_failure)
                .unwrap_or_default();
            container_projection_result_item::Item::Failure(failure)
        }
        other => {
            debug_assert!(
                false,
                "unrecognized container projection item kind: {other:?}"
            );
            return None;
        }
    };
    Some(ContainerProjectionResultItem {
        container_id,
        item: Some(item),
    })
}

fn encode_document_pull_response(raw: &Value) -> DocumentPullResponse {
    let page = raw.get("pullPage");
    let accepted = raw
        .get("acceptedOutgoingUpdateIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let bundles = raw
        .get("contentKeyBundles")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().map(val_json).collect())
        .unwrap_or_default();
    let updates = raw
        .get("updates")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().map(val_json).collect())
        .unwrap_or_default();
    DocumentPullResponse {
        document_id: val_str(raw, "documentId").unwrap_or_default(),
        accepted_outgoing_update_ids: accepted,
        commit_lsn: val_str(raw, "commitLsn"),
        commit_lsn_tracked: val_bool(raw, "commitLsnTracked").unwrap_or(false),
        content_key_bundles_json: bundles,
        pull_page: Some(DocumentPullPageSummary {
            has_more: page.and_then(|p| val_bool(p, "hasMore")).unwrap_or(false),
            next_cursor: page.and_then(|p| val_str(p, "nextCursor")),
            through_update_count: page
                .and_then(|p| val_u64(p, "throughUpdateCount"))
                .unwrap_or(0),
            through_update_id: page.and_then(|p| val_str(p, "throughUpdateId")),
        }),
        updates_json: updates,
    }
}

fn parse_remote_workflow_kind(kind: &str) -> Option<RemoteWorkflowKind> {
    match kind {
        "remoteContainerMutation" => Some(RemoteWorkflowKind::RemoteContainerMutation),
        "remoteAuthWorkflow" => Some(RemoteWorkflowKind::RemoteAuthWorkflow),
        "remoteOrgWorkflow" => Some(RemoteWorkflowKind::RemoteOrgWorkflow),
        "remoteRootAdmin" => Some(RemoteWorkflowKind::RemoteRootAdmin),
        "containerDeletePurge" => Some(RemoteWorkflowKind::ContainerDeletePurge),
        _ => None,
    }
}

pub(crate) fn encode_workflow_result(raw: &Value) -> Option<SyncWorkflowResult> {
    let kind = raw.get("kind").and_then(Value::as_str)?;
    let ok = val_bool(raw, "ok").unwrap_or(false);
    if let Some(remote_kind) = parse_remote_workflow_kind(kind) {
        return Some(SyncWorkflowResult {
            result: Some(sync_workflow_result::Result::RemoteWorkflow(
                RemoteWorkflowResult {
                    kind: remote_kind.into(),
                    operation: val_str(raw, "operation").unwrap_or_default(),
                    request_id: val_u64(raw, "requestId"),
                    ok,
                    data_json: raw.get("data").filter(|v| !v.is_null()).map(val_json),
                    sensitive_result_available: val_bool(raw, "sensitiveResultAvailable"),
                    error: val_str(raw, "error"),
                    status: val_u32(raw, "status"),
                    error_code: val_str(raw, "errorCode"),
                    server_may_have_committed: val_bool(raw, "serverMayHaveCommitted"),
                },
            )),
        });
    }
    let request_id = val_u64(raw, "requestId").unwrap_or(0);
    let inner = match kind {
        "documentPullPage" => {
            sync_workflow_result::Result::DocumentPullPage(DocumentPullPageWorkflowResult {
                request_id,
                ok,
                response: raw
                    .get("response")
                    .filter(|v| !v.is_null())
                    .map(encode_document_pull_response),
                error: val_str(raw, "error"),
            })
        }
        "purgeProofFetch" => {
            sync_workflow_result::Result::PurgeProofFetch(PurgeProofFetchWorkflowResult {
                request_id,
                ok,
                document_id: val_str(raw, "documentId").unwrap_or_default(),
                proof_json: raw.get("proof").filter(|v| !v.is_null()).map(val_json),
                error: val_str(raw, "error"),
            })
        }
        "containerProjectionsQuery" => {
            let results = raw
                .get("results")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(encode_projection_item).collect())
                .unwrap_or_default();
            sync_workflow_result::Result::ContainerProjectionsQuery(
                ContainerProjectionsQueryWorkflowResult {
                    request_id,
                    ok,
                    results,
                    error: val_str(raw, "error"),
                },
            )
        }
        "documentAttachmentsList" => {
            let attachments_json = raw
                .get("attachments")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().map(val_json).collect())
                .unwrap_or_default();
            sync_workflow_result::Result::DocumentAttachmentsList(
                DocumentAttachmentsListWorkflowResult {
                    request_id,
                    ok,
                    document_id: val_str(raw, "documentId").unwrap_or_default(),
                    attachments_json,
                    error: val_str(raw, "error"),
                },
            )
        }
        _ => {
            debug_assert!(false, "unrecognized sync workflow result kind: {kind}");
            return None;
        }
    };
    Some(SyncWorkflowResult {
        result: Some(inner),
    })
}

impl WasmSyncRuntime {
    /// Whether queued document/attachment syncs (both pre-credentials buffer
    /// entries and scheduler lanes) can be drained by sync pumps (active,
    /// authenticated, online, and not stopped waiting on manual host sign-in).
    pub(crate) fn exposes_queued_syncs(&self) -> bool {
        self.online
            && self.engine.lifecycle() == SyncEngineLifecycle::Active
            && self.engine.session().is_some()
            && !matches!(
                self.session_renewal.standing(),
                SessionStanding::HostSignInRequired
            )
    }

    /// Collects `(local_id, document_id)` pairs for pending document or
    /// attachment syncs across the pre-credentials buffer, runnable queued
    /// scheduler lanes, and the active in-flight HTTP operation (kept last so
    /// UI projections treat the tail entry as running).
    pub(crate) fn collect_pending_sync_pairs(&self, attachments: bool) -> Vec<(&str, &str)> {
        let in_flight = if attachments {
            self.driver.in_flight_attachment_sync()
        } else {
            self.driver.in_flight_document_sync()
        };
        let mut out = Vec::new();
        if self.exposes_queued_syncs() {
            let (buffered, scheduled) = if attachments {
                (
                    &self.pending_attachment_syncs,
                    self.engine.scheduler().queued_attachment_syncs(),
                )
            } else {
                (
                    &self.pending_document_syncs,
                    self.engine.scheduler().queued_document_syncs(),
                )
            };
            for (local_id, document_id) in buffered.values() {
                let pair = (local_id.as_str(), document_id.as_str());
                if Some(pair) != in_flight && !out.contains(&pair) {
                    out.push(pair);
                }
            }
            for pair in scheduled {
                if Some(pair) != in_flight && !out.contains(&pair) {
                    out.push(pair);
                }
            }
        }
        if let Some(active) = in_flight {
            out.push(active);
        }
        out
    }
}

fn encode_pending_syncs(pairs: Vec<(&str, &str)>) -> Vec<PendingDocumentSync> {
    pairs
        .into_iter()
        .map(|(local_id, document_id)| PendingDocumentSync {
            local_id: local_id.to_owned(),
            document_id: document_id.to_owned(),
        })
        .collect()
}

/// Encodes `WasmSyncRuntime` status, raw binary [`ClientHostEffect`] list, and
/// optional one-shot workflow result into a typed Protobuf [`SyncStatus`].
#[inline(never)]
pub(crate) fn encode_sync_status_proto(
    rt: &WasmSyncRuntime,
    effects: &[ClientHostEffect],
    workflow_result: Option<&Value>,
) -> SyncStatus {
    let lifecycle = match rt.engine.lifecycle() {
        SyncEngineLifecycle::Active => SyncLifecycle::Active,
        SyncEngineLifecycle::LoggedOut => SyncLifecycle::LoggedOut,
    };
    let session_standing = match rt.session_renewal.standing() {
        SessionStanding::Usable { .. } => ProtoSessionStanding::Usable,
        SessionStanding::Due { .. } | SessionStanding::Renewing { .. } => {
            ProtoSessionStanding::Renewing
        }
        SessionStanding::HostSignInRequired => ProtoSessionStanding::SignInRequired,
    };
    let realtime_state = match rt.engine.realtime().connection_state() {
        RealtimeConnectionState::Disconnected { .. } => RealtimeState::Disconnected,
        RealtimeConnectionState::Connecting { .. } => RealtimeState::Connecting,
        RealtimeConnectionState::AwaitingTree { .. } => RealtimeState::AwaitingTree,
        RealtimeConnectionState::DeclaringInitial { .. } => RealtimeState::DeclaringInitial,
        RealtimeConnectionState::Acknowledged { .. } => RealtimeState::Acknowledged,
        RealtimeConnectionState::Closed => RealtimeState::Closed,
    };
    let organization_memberships = rt
        .memberships
        .applied
        .iter()
        .map(|m| OrganizationMembershipSummary {
            organization_id: m.organization_id.clone(),
            is_personal_organization_owner: m.is_personal_organization_owner,
            sync_paused: m.sync_paused,
            leave_requested_at: m.leave_requested_at.clone(),
        })
        .collect();
    let last_lane_errors = rt
        .engine
        .lane_errors()
        .map(|(k, v)| (k.to_owned(), v.to_owned()))
        .collect();

    SyncStatus {
        lifecycle: lifecycle.into(),
        authenticated: rt.engine.session().is_some(),
        credentials_installed: rt.executor.is_some(),
        realtime_state: realtime_state.into(),
        tree_ready: rt.engine.is_tree_ready(),
        root_listing_confirmed: rt.root_listing_refresh.is_confirmed(),
        root_listing_confirmed_generation: rt.root_listing_refresh.confirmed_generation(),
        root_listing_confirmed_at: rt.root_listing_refresh.confirmed_at().map(str::to_owned),
        root_refresh_in_progress: rt.root_listing_refresh.is_refresh_in_progress(),
        discovery_http_in_flight: rt.driver.has_discovery_http_in_flight(),
        organization_memberships_revision: rt
            .engine
            .realtime()
            .applied_memberships_revision()
            .map(str::to_owned),
        organization_memberships,
        pending_http_request_id: rt.driver.pending_http_request_id(),
        primary_attention: rt
            .engine
            .primary_attention_code()
            .map(|code| SyncRefusalCode::as_str(code).to_owned()),
        last_lane_errors,
        pending_document_syncs: encode_pending_syncs(rt.collect_pending_sync_pairs(false)),
        pending_attachment_syncs: encode_pending_syncs(rt.collect_pending_sync_pairs(true)),
        last_workflow_result: workflow_result.and_then(encode_workflow_result),
        effects: effects.iter().filter_map(encode_host_effect).collect(),
        renewed_session_workflow_id: rt.session_renewal.renewed_workflow_id(),
        session_standing: session_standing.into(),
        active_http_request_ids: rt.driver.active_http_request_ids(),
        active_foreground_workflow_ids: rt.driver.active_foreground_workflow_ids(),
        can_start_foreground_concurrent: rt.can_start_foreground_concurrent(),
        can_start_exclusive: rt.can_start_exclusive(),
        cancelled_workflow_results: rt
            .cancelled_workflow_results
            .iter()
            .filter_map(encode_workflow_result)
            .collect(),
    }
}
