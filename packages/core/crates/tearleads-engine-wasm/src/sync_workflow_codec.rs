//! JSON encoders for step-driven sync workflow results and sync runtime status.

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_engine::sync::attachments::BlobAttachmentSummaryWire;
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::document_sync_wire::DocumentSyncResponseWire;
use tearleads_engine::sync::projections_wire::DecodedContainerProjectionItem;
use tearleads_engine::sync::realtime::RealtimeConnectionState;

use crate::sync_effects::{PendingHttpOp, encode_host_effects};
use crate::sync_runtime::WasmSyncRuntime;

pub(crate) fn encode_logout_cancelled_workflow(op: PendingHttpOp) -> Option<Value> {
    match op {
        PendingHttpOp::DocumentPullPage(p) => Some(json!({
            "kind": "documentPullPage",
            "requestId": p.request_id,
            "ok": false,
            "error": "sync logged out while request was in flight",
        })),
        PendingHttpOp::PurgeProofFetch(p) => Some(json!({
            "kind": "purgeProofFetch",
            "requestId": p.request_id,
            "ok": false,
            "documentId": p.document_id,
            "error": "sync logged out while request was in flight",
        })),
        PendingHttpOp::ContainerProjectionsQuery(p) => Some(json!({
            "kind": "containerProjectionsQuery",
            "requestId": p.workflow_request_id,
            "ok": false,
            "error": "sync logged out while request was in flight",
        })),
        PendingHttpOp::DocumentAttachmentsList(p) => Some(json!({
            "kind": "documentAttachmentsList",
            "requestId": p.request_id,
            "ok": false,
            "documentId": p.document_id,
            "error": "sync logged out while request was in flight",
        })),
        PendingHttpOp::RemoteWorkflow(r) if r.is_background() => None,
        PendingHttpOp::RemoteWorkflow(r) => {
            let committed = r.server_may_have_committed();
            let code = if committed {
                "logout_cancelled_outcome_unknown"
            } else {
                "logout_cancelled"
            };
            Some(json!({
                "kind": r.workflow_kind(),
                "operation": r.operation_name(),
                "requestId": r.workflow_id(),
                "ok": false,
                "error": "sync logged out while request was in flight",
                "errorCode": code,
                "serverMayHaveCommitted": committed,
            }))
        }
        PendingHttpOp::MintWsTicket { .. }
        | PendingHttpOp::ParentLanePage(_)
        | PendingHttpOp::DocumentLanePage(_)
        | PendingHttpOp::IntentReplay(_)
        | PendingHttpOp::DocumentSync(_)
        | PendingHttpOp::AttachmentSync(_)
        | PendingHttpOp::RefreshOrganizationMemberships { .. }
        | PendingHttpOp::Logout { .. } => None,
    }
}

pub(crate) fn encode_pull_response(resp: &DocumentSyncResponseWire) -> Value {
    let updates: Vec<Value> = resp
        .updates
        .iter()
        .map(|u| {
            json!({
                "id": u.id,
                "documentId": u.document_id,
                "accessEpoch": u.access_epoch,
                "authorFingerprint": u.author_fingerprint,
                "createdAt": u.created_at,
                "dependencyVersionVector": u.dependency_version_vector,
                "partialStartVersionVector": u.partial_start_version_vector,
                "partialEndVersionVector": u.partial_end_version_vector,
                "plaintextHash": u.plaintext_hash,
                "encryptedData": u.encrypted_data,
                "writeHeader": u.write_header,
            })
        })
        .collect();
    json!({
        "documentId": resp.document_id,
        "acceptedOutgoingUpdateIds": resp.accepted_outgoing_update_ids,
        "commitLsn": resp.commit_lsn,
        "commitLsnTracked": resp.commit_lsn_tracked,
        "contentKeyBundles": resp.content_key_bundles,
        "pullPage": {
            "hasMore": resp.pull_page.has_more,
            "nextCursor": resp.pull_page.next_cursor,
            "throughUpdateCount": resp.pull_page.through_update_count,
            "throughUpdateId": resp.pull_page.through_update_id,
        },
        "updates": updates,
    })
}

pub(crate) fn encode_attachment_summary(att: &BlobAttachmentSummaryWire) -> Value {
    json!({
        "bindingId": att.binding_id,
        "blobId": att.blob_id,
        "slotId": att.slot_id,
        "previousBindingId": att.previous_binding_id,
        "documentManifestHash": att.document_manifest_hash,
        "bindingEvent": att.binding_event,
        "writeHeader": att.write_header,
        "blobKekTargets": att.blob_kek_targets,
        "writeAuthorization": att.write_authorization,
        "contentKeyBundle": att.content_key_bundle,
        "contentKeyEpoch": att.content_key_epoch,
    })
}

pub(crate) fn encode_projection_item(item: DecodedContainerProjectionItem) -> Value {
    match item {
        DecodedContainerProjectionItem::Projection {
            container_id,
            projection,
            metadata_document,
            metadata_document_failure,
        } => json!({
            "kind": "projection",
            "containerId": container_id,
            "projection": projection,
            "metadataDocument": metadata_document,
            "metadataDocumentFailure": metadata_document_failure.map(|f| json!({
                "status": f.status,
                "code": f.code,
                "error": f.error,
            })),
        }),
        DecodedContainerProjectionItem::Failure {
            container_id,
            failure,
        } => json!({
            "kind": "failure",
            "containerId": container_id,
            "failure": {
                "status": failure.status,
                "code": failure.code,
                "error": failure.error,
            },
        }),
    }
}

impl WasmSyncRuntime {
    pub(crate) fn status_json(&self, effects: &[HostEffect]) -> Value {
        self.status_json_with_workflow(effects, None)
    }

    pub(crate) fn status_json_with_workflow(
        &self,
        effects: &[HostEffect],
        workflow_result: Option<&Value>,
    ) -> Value {
        let lifecycle = match self.engine.lifecycle() {
            SyncEngineLifecycle::Active => "active",
            SyncEngineLifecycle::LoggedOut => "logged_out",
        };
        let realtime_state = match self.engine.realtime().connection_state() {
            RealtimeConnectionState::Disconnected { .. } => "disconnected",
            RealtimeConnectionState::Connecting { .. } => "connecting",
            RealtimeConnectionState::AwaitingTree { .. } => "awaiting_tree",
            RealtimeConnectionState::DeclaringInitial { .. } => "declaring_initial",
            RealtimeConnectionState::Acknowledged { .. } => "acknowledged",
            RealtimeConnectionState::Closed => "closed",
        };
        let mut pending_docs: Vec<Value> = self
            .pending_document_syncs
            .values()
            .map(
                |(local_id, document_id)| json!({ "localId": local_id, "documentId": document_id }),
            )
            .collect();
        if let Some((local_id, document_id)) = self.driver.in_flight_document_sync()
            && !self
                .pending_document_syncs
                .values()
                .any(|(l, d)| l == local_id && d == document_id)
        {
            pending_docs.push(json!({ "localId": local_id, "documentId": document_id }));
        }
        let mut pending_atts: Vec<Value> = self
            .pending_attachment_syncs
            .values()
            .map(
                |(local_id, document_id)| json!({ "localId": local_id, "documentId": document_id }),
            )
            .collect();
        if let Some((local_id, document_id)) = self.driver.in_flight_attachment_sync()
            && !self
                .pending_attachment_syncs
                .values()
                .any(|(l, d)| l == local_id && d == document_id)
        {
            pending_atts.push(json!({ "localId": local_id, "documentId": document_id }));
        }
        let memberships_json: Vec<Value> = self
            .memberships
            .applied
            .iter()
            .map(crate::sync_memberships::encode_organization_membership)
            .collect();
        let last_lane_errors: serde_json::Map<String, Value> = self
            .last_lane_errors
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        json!({
            "lifecycle": lifecycle,
            "authenticated": self.engine.session().is_some(),
            "credentialsInstalled": self.executor.is_some(),
            "realtimeState": realtime_state,
            "treeReady": self.engine.is_tree_ready(),
            "rootListingConfirmed": self.root_listing_refresh.is_confirmed(),
            "rootListingConfirmedGeneration": self.root_listing_refresh.confirmed_generation(),
            "rootListingConfirmedAt": self.root_listing_refresh.confirmed_at(),
            "rootRefreshInProgress": self.root_listing_refresh.is_refresh_in_progress(),
            "discoveryHttpInFlight": self.driver.has_discovery_http_in_flight(),
            "organizationMembershipsRevision": self.engine.realtime().applied_memberships_revision(),
            "organizationMemberships": memberships_json,
            "pendingHttpRequestId": self.driver.pending_http_request_id(),
            "primaryAttention": self.engine.primary_attention_code().map(SyncRefusalCode::as_str),
            "lastLaneErrors": Value::Object(last_lane_errors),
            "pendingDocumentSyncs": pending_docs,
            "pendingAttachmentSyncs": pending_atts,
            "lastWorkflowResult": workflow_result,
            "effects": encode_host_effects(effects),
        })
    }

    pub(crate) fn retry_container_projections_query(
        &mut self,
        op: &crate::sync_effects::ContainerProjectionsOpState,
        clock: crate::host_bridge::FixedClock,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let mut retry_http = crate::sync_effects::StepHttpPort::capture();
        let mut held_scratch = self.engine.held_citations_mut().clone();
        let captured = self
            .engine
            .http_client(&mut retry_http, &clock)
            .map(|mut client| {
                let _ = tearleads_engine::sync::projections::query_container_writer_projections(
                    &mut client,
                    &op.container_ids,
                    op.include_metadata_document,
                    &mut held_scratch,
                );
            })
            .ok()
            .and_then(|()| retry_http.take_captured());
        if let Some(request) = captured {
            let next_request_id = self.driver.alloc_request_id();
            self.driver.transition(
                crate::sync_state::DriverEvent::StartHttp(
                    crate::sync_effects::PendingHttpOp::ContainerProjectionsQuery(Box::new(
                        crate::sync_effects::ContainerProjectionsOpState {
                            request_id: next_request_id,
                            workflow_request_id: op.workflow_request_id,
                            container_ids: op.container_ids.clone(),
                            include_metadata_document: op.include_metadata_document,
                            attempt: op.attempt.saturating_add(1),
                        },
                    )),
                ),
                effects,
            );
            effects.push(HostEffect::SendHttp {
                request_id: next_request_id,
                request,
            });
            return None;
        }
        Some(json!({
            "kind": "containerProjectionsQuery",
            "requestId": op.workflow_request_id,
            "ok": false,
            "error": "principal history preparation retry failed to capture HTTP request",
        }))
    }
}
