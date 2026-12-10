//! Step-driven Sans-I/O workflow handlers (`DocumentPullPage`, `PurgeProofFetch`,
//! `ContainerProjectionsQuery`, `DocumentAttachmentsList`) for
//! [`super::sync_runtime::WasmSyncRuntime`].

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_engine::sync::attachments::{BlobAttachmentSummaryWire, list_document_attachments};
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::document_pull::pull_document_page;
use tearleads_engine::sync::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use tearleads_engine::sync::projections::query_container_writer_projections;
use tearleads_engine::sync::projections_wire::DecodedContainerProjectionItem;
use tearleads_engine::sync::purge::fetch_document_purge_proof;
use tearleads_engine::sync::realtime::RealtimeConnectionState;

use crate::host_bridge::{EngineHostCallbacks, FixedClock};
use crate::sync_effects::{
    ContainerProjectionsOpState, DocumentAttachmentsOpState, DocumentPullOpState, PendingHttpOp,
    PurgeProofOpState, StepHttpPort, encode_host_effects,
};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;

fn encode_pull_response(resp: &DocumentSyncResponseWire) -> Value {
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

fn encode_attachment_summary(att: &BlobAttachmentSummaryWire) -> Value {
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

fn encode_projection_item(item: DecodedContainerProjectionItem) -> Value {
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
    fn ensure_workflow_slot(&self) -> Result<(), (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(|e| ("sync_error", e.to_string()))?;
        if self.engine.session().is_none() {
            return Err((
                "sync_unauthenticated",
                "sync session is required before starting HTTP workflows".to_owned(),
            ));
        }
        if self.driver.is_http_in_flight() {
            return Err((
                "sync_http_busy",
                "another sync HTTP operation is already in flight".to_owned(),
            ));
        }
        Ok(())
    }

    fn emit_workflow_http(&mut self, op: PendingHttpOp, request: HttpRequest) -> Value {
        let request_id = op.request_id();
        let mut effects = Vec::new();
        self.driver
            .transition(DriverEvent::StartHttp(op), &mut effects);
        effects.push(HostEffect::SendHttp {
            request_id,
            request,
        });
        self.status_json(&effects)
    }

    pub(crate) fn start_document_pull_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        frontier: DocumentPullFrontier,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_workflow_slot()?;
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let res = pull_document_page(&mut client, &frontier);
        drop(client);
        let Some(request) = http.take_captured() else {
            let msg = res.err().map_or_else(
                || "failed to capture document pull HTTP request".to_owned(),
                |e| e.to_string(),
            );
            return Err(("sync_error", msg));
        };
        let request_id = self.driver.alloc_request_id();
        Ok(self.emit_workflow_http(
            PendingHttpOp::DocumentPullPage(Box::new(DocumentPullOpState {
                request_id,
                frontier,
            })),
            request,
        ))
    }

    pub(crate) fn finish_document_pull_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &DocumentPullOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) {
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let outcome = self
            .engine
            .http_client(&mut http, &clock)
            .and_then(|mut client| pull_document_page(&mut client, &op.frontier));
        match outcome {
            Ok(resp) => {
                self.last_workflow_result = Some(json!({
                    "kind": "documentPullPage",
                    "requestId": op.request_id,
                    "ok": true,
                    "response": encode_pull_response(&resp),
                }));
                effects.push(HostEffect::InvalidateSlices {
                    slice_keys: vec!["documents".to_owned(), "sync-queues".to_owned()],
                });
            }
            Err(err) => {
                self.last_workflow_result = Some(json!({
                    "kind": "documentPullPage",
                    "requestId": op.request_id,
                    "ok": false,
                    "error": err.to_string(),
                }));
            }
        }
    }

    pub(crate) fn start_purge_proof_fetch<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        document_id: String,
        checkpoint_manifest_hash: Option<String>,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_workflow_slot()?;
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let res = fetch_document_purge_proof(
            &mut client,
            &document_id,
            checkpoint_manifest_hash.as_deref(),
        );
        drop(client);
        let Some(request) = http.take_captured() else {
            let msg = res.err().map_or_else(
                || "failed to capture purge proof HTTP request".to_owned(),
                |e| e.to_string(),
            );
            return Err(("sync_error", msg));
        };
        let request_id = self.driver.alloc_request_id();
        Ok(self.emit_workflow_http(
            PendingHttpOp::PurgeProofFetch(Box::new(PurgeProofOpState {
                request_id,
                document_id,
                checkpoint_manifest_hash,
            })),
            request,
        ))
    }

    pub(crate) fn finish_purge_proof_fetch<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &PurgeProofOpState,
        response: Result<HttpResponse, PortError>,
    ) {
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let outcome = self
            .engine
            .http_client(&mut http, &clock)
            .and_then(|mut client| {
                fetch_document_purge_proof(
                    &mut client,
                    &op.document_id,
                    op.checkpoint_manifest_hash.as_deref(),
                )
            });
        self.last_workflow_result = Some(match outcome {
            Ok(proof) => json!({
                "kind": "purgeProofFetch",
                "requestId": op.request_id,
                "ok": true,
                "documentId": op.document_id,
                "proof": proof,
            }),
            Err(err) => json!({
                "kind": "purgeProofFetch",
                "requestId": op.request_id,
                "ok": false,
                "documentId": op.document_id,
                "error": err.to_string(),
            }),
        });
    }

    pub(crate) fn start_container_projections_query<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        container_ids: Vec<String>,
        include_metadata_document: bool,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_workflow_slot()?;
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut held_scratch = self.engine.held_citations_mut().clone();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let res = query_container_writer_projections(
            &mut client,
            &container_ids,
            include_metadata_document,
            &mut held_scratch,
        );
        drop(client);
        let Some(request) = http.take_captured() else {
            let msg = res.err().map_or_else(
                || "failed to capture container projections HTTP request".to_owned(),
                |e| e.to_string(),
            );
            return Err(("sync_error", msg));
        };
        let request_id = self.driver.alloc_request_id();
        Ok(self.emit_workflow_http(
            PendingHttpOp::ContainerProjectionsQuery(Box::new(ContainerProjectionsOpState {
                request_id,
                container_ids,
                include_metadata_document,
            })),
            request,
        ))
    }

    pub(crate) fn finish_container_projections_query<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &ContainerProjectionsOpState,
        response: Result<HttpResponse, PortError>,
    ) {
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let mut held = self.engine.held_citations_mut().clone();
        let outcome = self
            .engine
            .http_client(&mut http, &clock)
            .and_then(|mut client| {
                query_container_writer_projections(
                    &mut client,
                    &op.container_ids,
                    op.include_metadata_document,
                    &mut held,
                )
            });
        self.last_workflow_result = Some(match outcome {
            Ok(batch) => {
                *self.engine.held_citations_mut() = held;
                let results: Vec<Value> = batch
                    .results
                    .into_iter()
                    .map(encode_projection_item)
                    .collect();
                json!({
                    "kind": "containerProjectionsQuery",
                    "requestId": op.request_id,
                    "ok": true,
                    "results": results,
                })
            }
            Err(err) => json!({
                "kind": "containerProjectionsQuery",
                "requestId": op.request_id,
                "ok": false,
                "error": err.to_string(),
            }),
        });
    }

    pub(crate) fn start_document_attachments_list<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        document_id: String,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_workflow_slot()?;
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(|e| ("sync_error", e.to_string()))?;
        let res = list_document_attachments(&mut client, &document_id);
        drop(client);
        let Some(request) = http.take_captured() else {
            let msg = res.err().map_or_else(
                || "failed to capture document attachments HTTP request".to_owned(),
                |e| e.to_string(),
            );
            return Err(("sync_error", msg));
        };
        let request_id = self.driver.alloc_request_id();
        Ok(self.emit_workflow_http(
            PendingHttpOp::DocumentAttachmentsList(Box::new(DocumentAttachmentsOpState {
                request_id,
                document_id,
            })),
            request,
        ))
    }

    pub(crate) fn finish_document_attachments_list<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &DocumentAttachmentsOpState,
        response: Result<HttpResponse, PortError>,
    ) {
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let outcome = self
            .engine
            .http_client(&mut http, &clock)
            .and_then(|mut client| list_document_attachments(&mut client, &op.document_id));
        self.last_workflow_result = Some(match outcome {
            Ok(items) => {
                let encoded: Vec<Value> = items.iter().map(encode_attachment_summary).collect();
                json!({
                    "kind": "documentAttachmentsList",
                    "requestId": op.request_id,
                    "ok": true,
                    "documentId": op.document_id,
                    "attachments": encoded,
                })
            }
            Err(err) => json!({
                "kind": "documentAttachmentsList",
                "requestId": op.request_id,
                "ok": false,
                "documentId": op.document_id,
                "error": err.to_string(),
            }),
        });
    }

    pub(crate) fn status_json(&self, effects: &[HostEffect]) -> Value {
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
        let pending_docs: Vec<Value> = self
            .pending_document_syncs
            .iter()
            .map(
                |(local_id, document_id)| json!({ "localId": local_id, "documentId": document_id }),
            )
            .collect();
        let pending_atts: Vec<Value> = self
            .pending_attachment_syncs
            .iter()
            .map(
                |(local_id, document_id)| json!({ "localId": local_id, "documentId": document_id }),
            )
            .collect();
        json!({
            "lifecycle": lifecycle,
            "authenticated": self.engine.session().is_some(),
            "realtimeState": realtime_state,
            "treeReady": self.engine.is_tree_ready(),
            "pendingHttpRequestId": self.driver.pending_http_request_id(),
            "primaryAttention": self.engine.primary_attention_code().map(SyncRefusalCode::as_str),
            "pendingDocumentSyncs": pending_docs,
            "pendingAttachmentSyncs": pending_atts,
            "lastWorkflowResult": self.last_workflow_result,
            "effects": encode_host_effects(effects),
        })
    }
}
