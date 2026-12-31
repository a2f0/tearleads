//! Projects Protobuf `SyncStatus` into the JSON assertion shape used by test harnesses.

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_proto::engine::v1 as pb;

fn proto_workflow_result_to_json(wf: &pb::SyncWorkflowResult) -> Option<Value> {
    let pb::sync_workflow_result::Result::RemoteWorkflow(rw) = wf.result.as_ref()?;
    let kind = match rw.kind() {
        pb::RemoteWorkflowKind::RemoteContainerMutation => "remoteContainerMutation",
        pb::RemoteWorkflowKind::RemoteAuthWorkflow => "remoteAuthWorkflow",
        pb::RemoteWorkflowKind::RemoteOrgWorkflow => "remoteOrgWorkflow",
        pb::RemoteWorkflowKind::RemoteRootAdmin => "remoteRootAdmin",
        pb::RemoteWorkflowKind::ContainerDeletePurge => "containerDeletePurge",
        pb::RemoteWorkflowKind::Unspecified => "",
    };
    let mut obj = json!({
        "kind": kind,
        "requestId": rw.request_id,
        "ok": rw.ok,
        "operation": rw.operation,
        "error": rw.error,
        "errorCode": rw.error_code,
        "status": rw.status,
        "serverMayHaveCommitted": rw.server_may_have_committed,
        "sensitiveResultAvailable": rw.sensitive_result_available,
    });
    if let Some(raw) = rw.data_json.as_deref() {
        obj["data"] = serde_json::from_str::<Value>(raw).expect("valid workflow data JSON");
    }
    Some(obj)
}

fn proto_effect_to_json(effect: &pb::HostEffect) -> Value {
    match effect.effect.as_ref().expect("host effect") {
        pb::host_effect::Effect::SendHttp(http) => {
            let method = match http.method() {
                pb::SyncHttpMethod::Post => "POST",
                pb::SyncHttpMethod::Put => "PUT",
                pb::SyncHttpMethod::Patch => "PATCH",
                pb::SyncHttpMethod::Delete => "DELETE",
                pb::SyncHttpMethod::Get | pb::SyncHttpMethod::Unspecified => "GET",
            };
            let headers: Vec<Value> = http
                .headers
                .iter()
                .map(|h| json!({ "name": h.name, "value": h.value }))
                .collect();
            json!({
                "type": "sendHttp",
                "requestId": http.request_id,
                "method": method,
                "url": http.url,
                "headers": headers,
                "bodyBase64": http.body.as_deref().map(encode_canonical_base64),
            })
        }
        pb::host_effect::Effect::InvalidateSlices(inv) => {
            json!({ "type": "invalidateSlices", "sliceKeys": inv.slice_keys })
        }
        pb::host_effect::Effect::ScheduleTimer(t) => {
            json!({ "type": "scheduleTimer", "timerId": t.timer_id, "delayMs": t.delay_ms })
        }
        pb::host_effect::Effect::CancelTimer(t) => {
            json!({ "type": "cancelTimer", "timerId": t.timer_id })
        }
        pb::host_effect::Effect::ConnectWebSocket(ws) => {
            json!({ "type": "connectWebSocket", "url": ws.url })
        }
        pb::host_effect::Effect::SendWebSocket(ws) => match &ws.frame {
            Some(pb::send_web_socket_effect::Frame::Text(t)) => {
                json!({ "type": "sendWebSocket", "text": t })
            }
            Some(pb::send_web_socket_effect::Frame::Binary(b)) => {
                json!({ "type": "sendWebSocket", "bytesBase64": encode_canonical_base64(b) })
            }
            None => json!({ "type": "sendWebSocket" }),
        },
        pb::host_effect::Effect::CloseWebSocket(ws) => {
            json!({ "type": "closeWebSocket", "code": ws.code, "reason": ws.reason })
        }
    }
}

fn realtime_state_str(state: pb::RealtimeState) -> &'static str {
    match state {
        pb::RealtimeState::Connecting => "connecting",
        pb::RealtimeState::AwaitingTree => "awaiting_tree",
        pb::RealtimeState::DeclaringInitial => "declaring_initial",
        pb::RealtimeState::Acknowledged => "acknowledged",
        pb::RealtimeState::Closed => "closed",
        pb::RealtimeState::Disconnected => "disconnected",
        pb::RealtimeState::Unspecified => "unspecified",
    }
}

fn encode_pending_syncs_json(items: &[pb::PendingDocumentSync]) -> Value {
    Value::Array(
        items
            .iter()
            .map(|p| json!({ "localId": p.local_id, "documentId": p.document_id }))
            .collect(),
    )
}

fn encode_memberships_json(items: &[pb::OrganizationMembershipSummary]) -> Value {
    Value::Array(
        items
            .iter()
            .map(|m| {
                json!({
                    "organizationId": m.organization_id,
                    "isPersonalOrganizationOwner": m.is_personal_organization_owner,
                    "syncPaused": m.sync_paused,
                    "leaveRequestedAt": m.leave_requested_at,
                })
            })
            .collect(),
    )
}

/// Projects a Protobuf `SyncStatus` into the JSON test-assertion shape.
pub(crate) fn proto_status_to_test_json(status: &pb::SyncStatus) -> Value {
    let effects: Vec<Value> = status.effects.iter().map(proto_effect_to_json).collect();
    let last_wf = status
        .last_workflow_result
        .as_ref()
        .and_then(proto_workflow_result_to_json)
        .unwrap_or(Value::Null);
    let cancelled: Vec<Value> = status
        .cancelled_workflow_results
        .iter()
        .filter_map(proto_workflow_result_to_json)
        .collect();
    let standing = match status.session_standing() {
        pb::SessionStanding::Renewing => "renewing",
        pb::SessionStanding::SignInRequired => "sign_in_required",
        pb::SessionStanding::Usable => "usable",
        pb::SessionStanding::Unspecified => "unspecified",
    };
    let lifecycle = match status.lifecycle() {
        pb::SyncLifecycle::Active => "active",
        pb::SyncLifecycle::LoggedOut => "logged_out",
        pb::SyncLifecycle::Unspecified => "unspecified",
    };
    let fields = [
        ("lifecycle", json!(lifecycle)),
        ("authenticated", json!(status.authenticated)),
        ("credentialsInstalled", json!(status.credentials_installed)),
        (
            "realtimeState",
            json!(realtime_state_str(status.realtime_state())),
        ),
        ("treeReady", json!(status.tree_ready)),
        ("rootListingConfirmed", json!(status.root_listing_confirmed)),
        (
            "rootListingConfirmedGeneration",
            json!(status.root_listing_confirmed_generation),
        ),
        (
            "rootListingConfirmedAt",
            json!(status.root_listing_confirmed_at),
        ),
        (
            "rootRefreshInProgress",
            json!(status.root_refresh_in_progress),
        ),
        (
            "discoveryHttpInFlight",
            json!(status.discovery_http_in_flight),
        ),
        (
            "organizationMembershipsRevision",
            json!(status.organization_memberships_revision),
        ),
        (
            "organizationMemberships",
            encode_memberships_json(&status.organization_memberships),
        ),
        ("sessionStanding", json!(standing)),
        ("primaryAttention", json!(status.primary_attention)),
        ("lastLaneErrors", json!(status.last_lane_errors)),
        (
            "renewedSessionWorkflowId",
            json!(status.renewed_session_workflow_id),
        ),
        (
            "pendingDocumentSyncs",
            encode_pending_syncs_json(&status.pending_document_syncs),
        ),
        (
            "pendingAttachmentSyncs",
            encode_pending_syncs_json(&status.pending_attachment_syncs),
        ),
        ("effects", Value::Array(effects)),
        (
            "activeHttpRequestIds",
            json!(status.active_http_request_ids),
        ),
        (
            "activeForegroundWorkflowIds",
            json!(status.active_foreground_workflow_ids),
        ),
        (
            "canStartForegroundConcurrent",
            json!(status.can_start_foreground_concurrent),
        ),
        ("canStartExclusive", json!(status.can_start_exclusive)),
        (
            "pendingHttpRequestId",
            json!(status.pending_http_request_id),
        ),
        ("lastWorkflowResult", last_wf),
        ("cancelledWorkflowResults", Value::Array(cancelled)),
    ];
    Value::Object(fields.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}
