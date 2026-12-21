//! Step-driven Sans-I/O workflow handlers (`DocumentPullPage`, `PurgeProofFetch`,
//! `ContainerProjectionsQuery`, `DocumentAttachmentsList`) for
//! [`super::sync_runtime::WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::attachments::list_document_attachments;
use tearleads_engine::sync::document_pull::pull_document_page;
use tearleads_engine::sync::document_sync_wire::DocumentPullFrontier;
use tearleads_engine::sync::projections::query_container_writer_projections;
use tearleads_engine::sync::purge::fetch_document_purge_proof;

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::remote_secrets::apply_held_citations_delta;
use crate::sync_effects::{
    ContainerProjectionsOpState, DocumentAttachmentsOpState, DocumentPullOpState, PendingHttpOp,
    PurgeProofOpState, StepHttpPort,
};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_workflow_codec::{
    encode_attachment_summary, encode_projection_item, encode_pull_response,
};

impl WasmSyncRuntime {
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

    fn emit_workflow_http<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: PendingHttpOp,
        request: HttpRequest,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
        let mut effects = Vec::new();
        self.start_foreground_http(op, request, host.now_ms(), &mut effects)?;
        Ok(effects)
    }

    pub(crate) fn start_document_pull_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        frontier: DocumentPullFrontier,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
        self.ensure_read_session(host)?;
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
        self.emit_workflow_http(
            host,
            PendingHttpOp::DocumentPullPage(Box::new(DocumentPullOpState {
                request_id,
                session_user_id: self.session_user_id(),
                frontier,
                cancelled: false,
            })),
            request,
        )
    }

    pub(crate) fn finish_document_pull_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &DocumentPullOpState,
        response: Result<HttpResponse, PortError>,
    ) -> Value {
        if op.cancelled {
            return json_obj! {
                "kind": "documentPullPage",
                "requestId": op.request_id,
                "ok": false,
                "error": format!("document '{}' was deleted while pull was in flight", op.frontier.document_id),
            };
        }
        if let Err((_, msg)) =
            self.ensure_document_workflow_allowed(host, &op.frontier.document_id, true)
        {
            return json_obj! {
                "kind": "documentPullPage",
                "requestId": op.request_id,
                "ok": false,
                "error": msg,
            };
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let outcome = self
            .engine
            .http_client(&mut http, &clock)
            .and_then(|mut client| pull_document_page(&mut client, &op.frontier));
        match outcome {
            Ok(resp) => json_obj! {
                "kind": "documentPullPage",
                "requestId": op.request_id,
                "ok": true,
                "response": encode_pull_response(&resp),
            },
            Err(err) => json_obj! {
                "kind": "documentPullPage",
                "requestId": op.request_id,
                "ok": false,
                "error": err.to_string(),
            },
        }
    }

    pub(crate) fn start_purge_proof_fetch<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        document_id: String,
        checkpoint_manifest_hash: Option<String>,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
        self.ensure_read_session(host)?;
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
        self.emit_workflow_http(
            host,
            PendingHttpOp::PurgeProofFetch(Box::new(PurgeProofOpState {
                request_id,
                session_user_id: self.session_user_id(),
                document_id,
                checkpoint_manifest_hash,
            })),
            request,
        )
    }

    pub(crate) fn finish_purge_proof_fetch<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &PurgeProofOpState,
        response: Result<HttpResponse, PortError>,
    ) -> Value {
        if let Err((_, msg)) = self.ensure_document_workflow_allowed(host, &op.document_id, false) {
            return json_obj! {
                "kind": "purgeProofFetch",
                "requestId": op.request_id,
                "ok": false,
                "documentId": &op.document_id,
                "error": msg,
            };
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
            Ok(proof) => json_obj! {
                "kind": "purgeProofFetch",
                "requestId": op.request_id,
                "ok": true,
                "documentId": &op.document_id,
                "proof": proof,
            },
            Err(err) => json_obj! {
                "kind": "purgeProofFetch",
                "requestId": op.request_id,
                "ok": false,
                "documentId": &op.document_id,
                "error": err.to_string(),
            },
        }
    }

    pub(crate) fn start_container_projections_query<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        container_ids: Vec<String>,
        include_metadata_document: bool,
        bypass_cache: bool,
    ) -> Result<crate::commands_remote::RemoteTapeRawOutput, (&'static str, String)> {
        self.ensure_read_session(host)?;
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
            && !bypass_cache
            && let Some(cached) = self
                .try_cached_container_projections_raw(host, &container_ids)
                .map_err(crate::cmd_errors::sync_err)?
        {
            return Ok((Vec::new(), Some(cached)));
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::capture();
        let mut client = self
            .engine
            .http_client(&mut http, &clock)
            .map_err(crate::cmd_errors::sync_err)?;
        let cited = Box::new(self.engine.held_citations_mut().clone());
        let res = query_container_writer_projections(
            &mut client,
            &container_ids,
            include_metadata_document,
            &mut cited.as_ref().clone(),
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
        Ok((
            self.emit_workflow_http(
                host,
                PendingHttpOp::ContainerProjectionsQuery(Box::new(ContainerProjectionsOpState {
                    request_id,
                    workflow_request_id: request_id,
                    session_user_id: self.session_user_id(),
                    cited,
                    container_ids,
                    include_metadata_document,
                    attempt: 0,
                })),
                request,
            )?,
            None,
        ))
    }

    pub(crate) fn finish_container_projections_query<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &ContainerProjectionsOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        {
            let mut storage = HostStoragePort::new(host);
            for cid in &op.container_ids {
                match self.engine.is_container_org_blocked(&mut storage, cid) {
                    Ok(true) => {
                        return Some(json_obj! {
                            "kind": "containerProjectionsQuery",
                            "requestId": op.workflow_request_id,
                            "ok": false,
                            "error": format!("sync is paused for container '{cid}'"),
                        });
                    }
                    Err(err) => {
                        return Some(json_obj! {
                            "kind": "containerProjectionsQuery",
                            "requestId": op.workflow_request_id,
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
        let mut held = op.cited.as_ref().clone();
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
        apply_held_citations_delta(self.engine.held_citations_mut(), &op.cited, held);
        match outcome {
            Ok(batch) => {
                let results: Vec<Value> = batch
                    .results
                    .into_iter()
                    .map(encode_projection_item)
                    .collect();
                Some(json_obj! {
                    "kind": "containerProjectionsQuery",
                    "requestId": op.workflow_request_id,
                    "ok": true,
                    "results": results,
                })
            }
            Err(SyncError::PreparationExhausted { .. }) if op.attempt < 8 => {
                self.retry_container_projections_query(op, clock, effects)
            }
            Err(err) => Some(json_obj! {
                "kind": "containerProjectionsQuery",
                "requestId": op.workflow_request_id,
                "ok": false,
                "error": err.to_string(),
            }),
        }
    }

    pub(crate) fn start_document_attachments_list<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        document_id: String,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
        self.ensure_read_session(host)?;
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
        self.emit_workflow_http(
            host,
            PendingHttpOp::DocumentAttachmentsList(Box::new(DocumentAttachmentsOpState {
                request_id,
                session_user_id: self.session_user_id(),
                document_id,
                cancelled: false,
            })),
            request,
        )
    }

    pub(crate) fn finish_document_attachments_list<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        op: &DocumentAttachmentsOpState,
        response: Result<HttpResponse, PortError>,
    ) -> Value {
        if op.cancelled {
            return json_obj! {
                "kind": "documentAttachmentsList",
                "requestId": op.request_id,
                "ok": false,
                "documentId": &op.document_id,
                "error": format!("document '{}' was deleted while attachment list was in flight", op.document_id),
            };
        }
        if let Err((_, msg)) = self.ensure_document_workflow_allowed(host, &op.document_id, true) {
            return json_obj! {
                "kind": "documentAttachmentsList",
                "requestId": op.request_id,
                "ok": false,
                "documentId": &op.document_id,
                "error": msg,
            };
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
                json_obj! {
                    "kind": "documentAttachmentsList",
                    "requestId": op.request_id,
                    "ok": true,
                    "documentId": &op.document_id,
                    "attachments": encoded,
                }
            }
            Err(err) => json_obj! {
                "kind": "documentAttachmentsList",
                "requestId": op.request_id,
                "ok": false,
                "documentId": &op.document_id,
                "error": err.to_string(),
            },
        }
    }
}
