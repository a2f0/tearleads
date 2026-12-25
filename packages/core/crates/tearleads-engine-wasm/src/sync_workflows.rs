//! Step-driven Sans-I/O workflow handler of `ContainerProjectionsQuery` for
//! [`super::sync_runtime::WasmSyncRuntime`].

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_engine::json_obj;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::projections::query_container_writer_projections;

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::remote_secrets::apply_held_citations_delta;
use crate::sync_effects::{ContainerProjectionsOpState, PendingHttpOp, StepHttpPort};
use crate::sync_runtime::WasmSyncRuntime;
use crate::sync_workflow_codec::encode_projection_item;

impl WasmSyncRuntime {
    pub(crate) fn start_container_projections_query<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        container_ids: Vec<String>,
        include_metadata_document: bool,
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
        let op = PendingHttpOp::ContainerProjectionsQuery(Box::new(ContainerProjectionsOpState {
            request_id,
            workflow_request_id: request_id,
            session_user_id: self.session_user_id(),
            cited,
            container_ids,
            include_metadata_document,
            attempt: 0,
        }));
        let mut effects = Vec::new();
        self.start_foreground_http(op, request, host.now_ms(), &mut effects)?;
        Ok((effects, None))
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
}
