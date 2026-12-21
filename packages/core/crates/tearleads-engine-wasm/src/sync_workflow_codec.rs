//! JSON encoders for step-driven sync workflow results and sync runtime status.

use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use tearleads_client::execution::HostEffect;
#[cfg(test)]
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_engine::json_obj;
use tearleads_engine::sync::attachments::BlobAttachmentSummaryWire;
#[cfg(test)]
use tearleads_engine::sync::coordinator::SyncEngineLifecycle;
use tearleads_engine::sync::document_sync_wire::DocumentSyncResponseWire;
use tearleads_engine::sync::projections_wire::DecodedContainerProjectionItem;
#[cfg(test)]
use tearleads_engine::sync::realtime::RealtimeConnectionState;

#[cfg(test)]
use crate::session_renewal::SessionStanding;
#[cfg(test)]
use crate::sync_effects::encode_host_effects;
use crate::sync_runtime::WasmSyncRuntime;

pub(crate) fn encode_pull_response(resp: &DocumentSyncResponseWire) -> Value {
    let updates: Vec<Value> = resp
        .updates
        .iter()
        .map(|u| {
            json_obj! {
                "id": &u.id,
                "documentId": &u.document_id,
                "accessEpoch": u.access_epoch,
                "authorFingerprint": &u.author_fingerprint,
                "createdAt": &u.created_at,
                "dependencyVersionVector": &u.dependency_version_vector,
                "partialStartVersionVector": &u.partial_start_version_vector,
                "partialEndVersionVector": &u.partial_end_version_vector,
                "plaintextHash": &u.plaintext_hash,
                "encryptedData": &u.encrypted_data,
                "writeHeader": &u.write_header,
            }
        })
        .collect();
    json_obj! {
        "documentId": &resp.document_id,
        "acceptedOutgoingUpdateIds": &resp.accepted_outgoing_update_ids,
        "commitLsn": &resp.commit_lsn,
        "commitLsnTracked": resp.commit_lsn_tracked,
        "contentKeyBundles": &resp.content_key_bundles,
        "pullPage": json_obj! {
            "hasMore": resp.pull_page.has_more,
            "nextCursor": &resp.pull_page.next_cursor,
            "throughUpdateCount": resp.pull_page.through_update_count,
            "throughUpdateId": &resp.pull_page.through_update_id,
        },
        "updates": updates,
    }
}

pub(crate) fn encode_attachment_summary(att: &BlobAttachmentSummaryWire) -> Value {
    json_obj! {
        "bindingId": &att.binding_id,
        "blobId": &att.blob_id,
        "slotId": &att.slot_id,
        "previousBindingId": &att.previous_binding_id,
        "documentManifestHash": &att.document_manifest_hash,
        "bindingEvent": &att.binding_event,
        "writeHeader": &att.write_header,
        "blobKekTargets": &att.blob_kek_targets,
        "writeAuthorization": &att.write_authorization,
        "contentKeyBundle": &att.content_key_bundle,
        "contentKeyEpoch": att.content_key_epoch,
    }
}

pub(crate) fn encode_projection_item(item: DecodedContainerProjectionItem) -> Value {
    match item {
        DecodedContainerProjectionItem::Projection {
            container_id,
            projection,
            metadata_document,
            metadata_document_failure,
        } => json_obj! {
            "kind": "projection",
            "containerId": container_id,
            "projection": projection,
            "metadataDocument": metadata_document,
            "metadataDocumentFailure": metadata_document_failure.map(|f| json_obj! {
                "status": f.status,
                "code": f.code,
                "error": f.error,
            }),
        },
        DecodedContainerProjectionItem::Failure {
            container_id,
            failure,
        } => json_obj! {
            "kind": "failure",
            "containerId": container_id,
            "failure": json_obj! {
                "status": failure.status,
                "code": failure.code,
                "error": failure.error,
            },
        },
    }
}

impl WasmSyncRuntime {
    #[cfg(test)]
    pub(crate) fn status_json(&self, effects: &[HostEffect]) -> Value {
        self.status_json_with_workflow(effects, None)
    }

    #[cfg(test)]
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
            .engine
            .lane_errors()
            .map(|(k, v)| (k.to_owned(), Value::String(v.to_owned())))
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
            "renewedSessionWorkflowId": self.session_renewal.renewed_workflow_id(),
            "sessionStanding": match self.session_renewal.standing() {
                SessionStanding::Usable { .. } => "usable",
                SessionStanding::Due { .. } | SessionStanding::Renewing { .. } => "renewing",
                SessionStanding::HostSignInRequired => "sign_in_required",
            },
            "pendingDocumentSyncs": pending_docs,
            "pendingAttachmentSyncs": pending_atts,
            "lastWorkflowResult": workflow_result,
            "activeHttpRequestIds": self.driver.active_http_request_ids(),
            "activeForegroundWorkflowIds": self.driver.active_foreground_workflow_ids(),
            "canStartForegroundConcurrent": self.can_start_foreground_concurrent(),
            "canStartExclusive": self.can_start_exclusive(),
            "cancelledWorkflowResults": self.cancelled_workflow_results,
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
        let cited = Box::new(self.engine.held_citations_mut().clone());
        let captured = self
            .engine
            .http_client(&mut retry_http, &clock)
            .map(|mut client| {
                let _ = tearleads_engine::sync::projections::query_container_writer_projections(
                    &mut client,
                    &op.container_ids,
                    op.include_metadata_document,
                    &mut cited.as_ref().clone(),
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
                            session_user_id: op.session_user_id.clone(),
                            cited,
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
        Some(json_obj! {
            "kind": "containerProjectionsQuery",
            "requestId": op.workflow_request_id,
            "ok": false,
            "error": "principal history preparation retry failed to capture HTTP request",
        })
    }

    /// Answers the query from the cache, unless one of the containers is not
    /// cached or is behind what this device has verified since.
    pub(crate) fn try_cached_container_projections_raw<H: crate::EngineHostCallbacks>(
        &mut self,
        host: &H,
        container_ids: &[String],
    ) -> Result<Option<Value>, tearleads_engine::sync::SyncError> {
        let Some(exec) = self.executor.as_ref() else {
            return Ok(None);
        };
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        let mut results = Vec::with_capacity(container_ids.len());
        for cid in container_ids {
            let Some(proj) = exec.cached_container_projection(&mut storage, cid)? else {
                return Ok(None);
            };
            results.push(json_obj! {
                "kind": "projection",
                "containerId": cid,
                "projection": proj,
                "metadataDocument": Value::Null,
                "metadataDocumentFailure": Value::Null,
            });
        }
        let request_id = self.driver.alloc_request_id();
        Ok(Some(json_obj! {
            "kind": "containerProjectionsQuery",
            "requestId": request_id,
            "ok": true,
            "results": results,
        }))
    }

    fn clear_container_recoverable_doc_failures<H: crate::EngineHostCallbacks>(
        storage: &mut crate::host_bridge::HostStoragePort<'_, H>,
        app_kind: &str,
        cid: &str,
    ) {
        let _ = tearleads_client::ports::StoragePort::exec(
            storage,
            &tearleads_client::ports::SqlQuery {
                sql: r#"UPDATE "documents"
                        SET sync_failure_code = NULL,
                            sync_failure_message = NULL,
                            sync_failure_attempted_at = NULL
                        WHERE app_kind = ?1
                          AND document_id IS NULL
                          AND (sync_failure_code IS NOT NULL OR sync_failure_message IS NOT NULL)
                          AND (
                            sync_failure_code IS NULL
                            OR sync_failure_code NOT IN (
                              ?3, ?4, ?5, 'path_too_deep', 'carried_rekey_limit_reached'
                            )
                          )
                          AND EXISTS (
                            SELECT 1 FROM "document_projection" p
                            WHERE p.local_id = "documents".local_id AND p.container_id = ?2
                          )"#
                .to_owned(),
                bindings: vec![
                    tearleads_client::ports::SqlValue::Text(app_kind.to_owned()),
                    tearleads_client::ports::SqlValue::Text(cid.to_owned()),
                    tearleads_client::ports::SqlValue::Text(
                        tearleads_client::repos::documents::FOREIGN_DOCUMENT_CREATE_REFUSAL_CODE
                            .to_owned(),
                    ),
                    tearleads_client::ports::SqlValue::Text(
                        tearleads_client::repos::documents::REMOTELY_PURGED_REFUSAL_CODE.to_owned(),
                    ),
                    tearleads_client::ports::SqlValue::Text(
                        tearleads_client::repos::documents::REFUTED_FOLDER_ROLE_REFUSAL_CODE
                            .to_owned(),
                    ),
                ],
            },
        );
    }

    pub(crate) fn request_container_document_crawl_recovery<H: crate::EngineHostCallbacks>(
        &mut self,
        host: &H,
        cid: String,
    ) {
        let mut storage = crate::host_bridge::HostStoragePort::new(host);
        let app_kind = self.engine.config().app_kind.clone();
        Self::clear_container_recoverable_doc_failures(&mut storage, &app_kind, &cid);
        if let Ok(Some(ctr)) =
            tearleads_client::repos::containers::get_container(&mut storage, &cid)
            && let Some(meta_id) = ctr.metadata_document_id.filter(|s| !s.is_empty())
        {
            let needs_meta_sync = match tearleads_client::repos::documents::get_document(
                &mut storage,
                tearleads_engine::editing::CONTAINER_METADATA_APP_KIND,
                &cid,
            ) {
                Ok(Some(doc)) => {
                    doc.snapshot_end_version.is_empty()
                        || !matches!(
                            doc.sync_failure,
                            tearleads_client::repos::documents::DocumentSyncFailure::None
                        )
                }
                _ => true,
            };
            if needs_meta_sync {
                let lane =
                    tearleads_engine::sync::coordinator::SyncLaneKind::MetadataDocumentSync {
                        container_id: cid.clone(),
                        document_id: meta_id.clone(),
                    };
                self.engine.scheduler_mut().clear_backoff(&lane.key());
                self.engine
                    .request_metadata_document_sync(cid.clone(), meta_id);
            }
        }
        if let Ok(res) = tearleads_client::ports::StoragePort::exec(
            &mut storage,
            &tearleads_client::ports::SqlQuery {
                sql: r#"SELECT d.local_id, d.document_id
                        FROM "documents" d
                        JOIN "document_container_projection" l ON l.document_id = d.document_id
                        WHERE d.app_kind = ?1
                          AND l.container_id = ?2
                          AND d.document_id IS NOT NULL
                          AND d.snapshot_end_version = ''"#
                    .to_owned(),
                bindings: vec![
                    tearleads_client::ports::SqlValue::Text(app_kind),
                    tearleads_client::ports::SqlValue::Text(cid.clone()),
                ],
            },
        ) {
            for row in res.rows {
                if let (
                    Some(tearleads_client::ports::SqlValue::Text(lid)),
                    Some(tearleads_client::ports::SqlValue::Text(did)),
                ) = (row.columns.get("local_id"), row.columns.get("document_id"))
                {
                    self.engine
                        .scheduler_mut()
                        .clear_backoff(&format!("doc:{did}"));
                    self.engine.request_document_sync(lid.clone(), did.clone());
                }
            }
        }
        self.clear_adoption_retry_for(&cid);
        self.request_document_lane_crawl(cid);
        self.engine.scheduler_mut().clear_backoff(
            &tearleads_engine::sync::coordinator_lanes::SyncLaneKind::LocalIntents.key(),
        );
        self.request_local_intents_replay();
    }
}
