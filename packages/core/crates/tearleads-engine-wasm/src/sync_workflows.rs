//! Step-driven Sans-I/O workflow handlers (`DocumentPullPage`, `PurgeProofFetch`,
//! `ContainerProjectionsQuery`, `DocumentAttachmentsList`) for
//! [`super::sync_runtime::WasmSyncRuntime`].

use serde_json::{Value, json};
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::sync::pauses::OrganizationSyncPauseRead;
use tearleads_engine::sync::attachments::list_document_attachments;
use tearleads_engine::sync::document_pull::pull_document_page;
use tearleads_engine::sync::document_sync_wire::DocumentPullFrontier;
use tearleads_engine::sync::projections::query_container_writer_projections;
use tearleads_engine::sync::purge::fetch_document_purge_proof;

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::sync_effects::{
    ContainerProjectionsOpState, DocumentAttachmentsOpState, DocumentPullOpState, PendingHttpOp,
    PurgeProofOpState, StepHttpPort,
};
use crate::sync_memberships::load_org_pauses_from_storage;
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_state::DriverEvent;
use crate::sync_workflow_codec::{
    encode_attachment_summary, encode_projection_item, encode_pull_response,
};

impl WasmSyncRuntime {
    fn ensure_workflow_slot<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
    ) -> Result<(), (&'static str, String)> {
        self.engine
            .ensure_active()
            .map_err(crate::cmd_errors::sync_err)?;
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
        if matches!(
            self.engine.pause_read_state(),
            OrganizationSyncPauseRead::Unread
        ) {
            let mut storage = HostStoragePort::new(host);
            load_org_pauses_from_storage(&mut storage, &mut self.engine);
        }
        Ok(())
    }

    fn ensure_document_workflow_allowed<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        document_id: &str,
        reject_purged: bool,
    ) -> Result<(), (&'static str, String)> {
        let mut storage = HostStoragePort::new(host);
        let app_kind = self.engine.config().app_kind.clone();
        let link_key = find_document_by_server_id(&mut storage, &app_kind, document_id)
            .map_err(crate::cmd_errors::repo_err)?
            .map_or_else(|| document_id.to_owned(), |d| d.local_id);
        if self
            .engine
            .is_document_keys_org_blocked(&mut storage, &link_key, document_id)
            .map_err(crate::cmd_errors::sync_err)?
        {
            return Err((
                "org_sync_paused",
                format!("sync is paused for document '{document_id}'"),
            ));
        }
        if reject_purged
            && get_document_purge_checkpoint(&mut storage, document_id)
                .map_err(crate::cmd_errors::repo_err)?
                .is_some()
        {
            return Err((
                "document_remotely_purged",
                format!("document '{document_id}' is terminally purged"),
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
        self.ensure_workflow_slot(host)?;
        self.ensure_document_workflow_allowed(host, &frontier.document_id, true)?;
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(crate::cmd_errors::sync_err)?;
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
                cancelled: false,
            })),
            request,
        ))
    }

    pub(crate) fn finish_document_pull_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &DocumentPullOpState,
        response: Result<HttpResponse, PortError>,
    ) -> Value {
        if op.cancelled {
            return json!({
                "kind": "documentPullPage",
                "requestId": op.request_id,
                "ok": false,
                "error": format!("document '{}' was deleted while pull was in flight", op.frontier.document_id),
            });
        }
        if let Err((_, msg)) =
            self.ensure_document_workflow_allowed(host, &op.frontier.document_id, true)
        {
            return json!({
                "kind": "documentPullPage",
                "requestId": op.request_id,
                "ok": false,
                "error": msg,
            });
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let outcome = self
            .engine
            .http_client(&mut http, &clock)
            .and_then(|mut client| pull_document_page(&mut client, &op.frontier));
        match outcome {
            Ok(resp) => json!({
                "kind": "documentPullPage",
                "requestId": op.request_id,
                "ok": true,
                "response": encode_pull_response(&resp),
            }),
            Err(err) => json!({
                "kind": "documentPullPage",
                "requestId": op.request_id,
                "ok": false,
                "error": err.to_string(),
            }),
        }
    }

    pub(crate) fn start_purge_proof_fetch<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        document_id: String,
        checkpoint_manifest_hash: Option<String>,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_workflow_slot(host)?;
        self.ensure_document_workflow_allowed(host, &document_id, false)?;
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(crate::cmd_errors::sync_err)?;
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
    ) -> Value {
        if let Err((_, msg)) = self.ensure_document_workflow_allowed(host, &op.document_id, false) {
            return json!({
                "kind": "purgeProofFetch",
                "requestId": op.request_id,
                "ok": false,
                "documentId": op.document_id,
                "error": msg,
            });
        }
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
        match outcome {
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
        }
    }

    pub(crate) fn start_container_projections_query<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        container_ids: Vec<String>,
        include_metadata_document: bool,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_workflow_slot(host)?;
        {
            let mut storage = HostStoragePort::new(host);
            for cid in &container_ids {
                if self
                    .engine
                    .is_container_org_blocked(&mut storage, cid)
                    .map_err(crate::cmd_errors::sync_err)?
                {
                    return Err((
                        "org_sync_paused",
                        format!("sync is paused for container '{cid}'"),
                    ));
                }
            }
        }
        if !include_metadata_document
            && let Some(exec) = self.executor.as_ref()
            && container_ids
                .iter()
                .all(|cid| exec.cached_verified_container_projection(cid).is_some())
        {
            let results: Vec<Value> = container_ids
                .iter()
                .filter_map(|cid| {
                    exec.cached_verified_container_projection(cid).map(|proj| {
                        json!({
                            "kind": "projection",
                            "containerId": cid,
                            "projection": proj,
                            "metadataDocument": Value::Null,
                            "metadataDocumentFailure": Value::Null,
                        })
                    })
                })
                .collect();
            let request_id = self.driver.alloc_request_id();
            let wf_result = json!({
                "kind": "containerProjectionsQuery",
                "requestId": request_id,
                "ok": true,
                "results": results,
            });
            return Ok(self.status_json_with_workflow(&[], Some(&wf_result)));
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(crate::cmd_errors::sync_err)?;
        let mut held_scratch = self.engine.held_citations_mut().clone();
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
    ) -> Value {
        {
            let mut storage = HostStoragePort::new(host);
            for cid in &op.container_ids {
                match self.engine.is_container_org_blocked(&mut storage, cid) {
                    Ok(true) => {
                        return json!({
                            "kind": "containerProjectionsQuery",
                            "requestId": op.request_id,
                            "ok": false,
                            "error": format!("sync is paused for container '{cid}'"),
                        });
                    }
                    Err(err) => {
                        return json!({
                            "kind": "containerProjectionsQuery",
                            "requestId": op.request_id,
                            "ok": false,
                            "error": err.to_string(),
                        });
                    }
                    Ok(false) => {}
                }
            }
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let outcome = self
            .engine
            .http_client(&mut http, &clock)
            .and_then(|mut client| {
                query_container_writer_projections(
                    &mut client,
                    &op.container_ids,
                    op.include_metadata_document,
                    self.engine.held_citations_mut(),
                )
            });
        match outcome {
            Ok(batch) => {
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
        }
    }

    pub(crate) fn start_document_attachments_list<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        document_id: String,
    ) -> Result<Value, (&'static str, String)> {
        self.ensure_workflow_slot(host)?;
        self.ensure_document_workflow_allowed(host, &document_id, true)?;
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(crate::cmd_errors::sync_err)?;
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
                cancelled: false,
            })),
            request,
        ))
    }

    pub(crate) fn finish_document_attachments_list<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &DocumentAttachmentsOpState,
        response: Result<HttpResponse, PortError>,
    ) -> Value {
        if op.cancelled {
            return json!({
                "kind": "documentAttachmentsList",
                "requestId": op.request_id,
                "ok": false,
                "documentId": op.document_id,
                "error": format!("document '{}' was deleted while attachment list was in flight", op.document_id),
            });
        }
        if let Err((_, msg)) = self.ensure_document_workflow_allowed(host, &op.document_id, true) {
            return json!({
                "kind": "documentAttachmentsList",
                "requestId": op.request_id,
                "ok": false,
                "documentId": op.document_id,
                "error": msg,
            });
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let outcome = self
            .engine
            .http_client(&mut http, &clock)
            .and_then(|mut client| list_document_attachments(&mut client, &op.document_id));
        match outcome {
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
        }
    }
}
