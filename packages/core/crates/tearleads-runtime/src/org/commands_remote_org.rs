//! Step-driven remote organization workflow executors (`syncDataUsage`,
//! `listPendingBlobDeletions`, `policyJournalRecover`) and compact
//! response encoders.

use serde_json::Value;
use tearleads_client::execution::HostEffect;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::org_read_model::{
    OrgReadModelReconcileOutcome, OrgReadModelReconciler, OrgReadModelSnapshot, OrgReadModelStep,
};
use tearleads_engine::admin::org_usage::{
    OrgDataUsageSyncOutcome, OrganizationDataUsage,
    list_accessible_organization_pending_blob_deletions, list_organization_pending_blob_deletions,
    sync_organization_data_usage,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::verified_read::is_rollback_refusal;

use crate::host_bridge::{
    EngineHostCallbacks, FixedClock, HostRng, HostStoragePort, format_epoch_ms_iso,
};
pub(crate) use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::remote::remote_tape::{
    OrgReadModelSyncOpState, RemoteWorkflowOpState, encode_remote_workflow_result,
    encode_sync_error_payload, push_invalidation_effect,
};
use crate::sync::sync_effects::{PendingHttpOp, StepHttpPort};
use crate::sync::sync_runtime::WasmSyncRuntime;

#[path = "commands_remote_org_founder.rs"]
pub(crate) mod founder;
#[path = "commands_remote_org_unanswered.rs"]
pub(crate) mod unanswered;

use unanswered::recover_saved_change;

impl WasmSyncRuntime {
    pub(crate) fn start_org_read_model_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        organization_id: &str,
        requester_user_id: &str,
        now_iso: String,
    ) -> Result<Vec<HostEffect>, (&'static str, String)> {
        self.ensure_remote_session(true)?;
        let now_ms = host.now_ms();
        let mut storage = HostStoragePort::new(host);
        let reconciler =
            OrgReadModelReconciler::start(&mut storage, organization_id, requester_user_id)
                .map_err(|e| crate::cmd_errors::tagged_err("org_error", e))?;
        let path_and_query = reconciler.next_request_path();
        let request = self
            .capture_admin_get(now_ms, &path_and_query)
            .map_err(crate::cmd_errors::sync_err)?;
        let workflow_id = self.driver.alloc_request_id();
        let session_user_id = self.engine.session().map(|s| s.user_id.clone());
        let mut effects = Vec::new();
        let op = RemoteWorkflowOpState::OrgReadModel(Box::new(OrgReadModelSyncOpState {
            workflow_id,
            request_id: workflow_id,
            session_user_id,
            organization_id: organization_id.to_owned(),
            requester_user_id: requester_user_id.to_owned(),
            now_iso,
            path_and_query,
            reconciler,
            sent_at_epoch: Some(self.trust_epoch()),
            background: false,
            bg_attempts: 0,
            bg_revocation: false,
        }));
        self.start_foreground_http(
            host,
            PendingHttpOp::RemoteWorkflow(Box::new(op)),
            request,
            now_ms,
            &mut effects,
        )?;
        if self.active_organization_id() == Some(organization_id) {
            self.sync_declared_organization(host, Some(organization_id), &mut effects);
        }
        Ok(effects)
    }

    pub(crate) fn try_start_background_org_read_model_sync<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        organization_id: String,
        prior_attempts: u32,
        revocation: bool,
        now_ms: u64,
        effects: &mut Vec<HostEffect>,
    ) {
        let Some(requester_user_id) = self.engine.session().map(|s| s.user_id.clone()) else {
            return;
        };
        let mut storage = HostStoragePort::new(host);
        let reconciler =
            match OrgReadModelReconciler::start(&mut storage, &organization_id, &requester_user_id)
            {
                Ok(r) => r,
                Err(err) => {
                    if crate::sync::sync_org_realtime::is_retryable_bg_sync_error(&err) {
                        self.schedule_bg_org_read_model_retry(
                            &organization_id,
                            prior_attempts,
                            revocation,
                            now_ms,
                        );
                    }
                    return;
                }
            };
        let path_and_query = reconciler.next_request_path();
        let request = match self.capture_admin_get(now_ms, &path_and_query) {
            Ok(req) => req,
            Err(err) => {
                if crate::sync::sync_org_realtime::is_retryable_bg_sync_error(&err) {
                    self.schedule_bg_org_read_model_retry(
                        &organization_id,
                        prior_attempts,
                        revocation,
                        now_ms,
                    );
                }
                return;
            }
        };
        let workflow_id = self.driver.alloc_request_id();
        let op = RemoteWorkflowOpState::OrgReadModel(Box::new(OrgReadModelSyncOpState {
            workflow_id,
            request_id: workflow_id,
            session_user_id: Some(requester_user_id.clone()),
            organization_id,
            requester_user_id,
            now_iso: format_epoch_ms_iso(now_ms),
            path_and_query,
            reconciler,
            sent_at_epoch: Some(self.trust_epoch()),
            background: true,
            bg_attempts: prior_attempts,
            bg_revocation: revocation,
        }));
        self.schedule_remote_http(host, op, request, effects);
    }

    pub(crate) fn deliver_org_read_model_page<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        mut st: OrgReadModelSyncOpState,
        response: Result<HttpResponse, PortError>,
        effects: &mut Vec<HostEffect>,
    ) -> Option<Value> {
        let is_bg = st.background;
        if self.engine.session().map(|s| s.user_id.as_str()) != st.session_user_id.as_deref() {
            return if is_bg {
                None
            } else {
                Some(crate::remote::remote_tape::encode_diverged_result(
                    "remoteOrgWorkflow",
                    "syncReadModel",
                    Some(st.workflow_id),
                    "org read-model sync aborted because active session user changed mid-flight",
                    false,
                ))
            };
        }
        let clock = FixedClock(host.now_ms());
        let mut http = StepHttpPort::replay(response);
        let page_result = self
            .build_step_sync_client(&mut http, &clock)
            .and_then(|sc| {
                AdminHttpClient::from_sync_client(sc).get_json(&st.path_and_query, true)
            });
        let overtaken = st
            .sent_at_epoch
            .is_some_and(|epoch| epoch != self.trust_epoch());
        match apply_org_read_model_page(host, &mut st, page_result, overtaken) {
            OrgReadModelPageOutcome::FetchNext(path_and_query) => {
                if is_bg
                    && (self
                        .engine
                        .is_organization_sync_blocked(&st.organization_id)
                        || (!st.bg_revocation
                            && self.active_organization_id() != Some(st.organization_id.as_str())))
                {
                    return None;
                }
                match self.capture_admin_get(host.now_ms(), &path_and_query) {
                    Ok(next_request) => {
                        st.request_id = self.driver.alloc_request_id();
                        st.sent_at_epoch = st.sent_at_epoch.is_some().then(|| self.trust_epoch());
                        st.path_and_query = path_and_query;
                        self.schedule_remote_http(
                            host,
                            RemoteWorkflowOpState::OrgReadModel(Box::new(st)),
                            next_request,
                            effects,
                        );
                        None
                    }
                    Err(err) => {
                        if is_bg {
                            if crate::sync::sync_org_realtime::is_retryable_bg_sync_error(&err) {
                                self.schedule_bg_org_read_model_retry(
                                    &st.organization_id,
                                    st.bg_attempts,
                                    st.bg_revocation,
                                    host.now_ms(),
                                );
                            }
                            None
                        } else {
                            Some(encode_remote_workflow_result(
                                "remoteOrgWorkflow",
                                "syncReadModel",
                                Some(st.workflow_id),
                                false,
                                encode_sync_error_payload(&err, false),
                            ))
                        }
                    }
                }
            }
            OrgReadModelPageOutcome::Finished {
                result,
                invalidate,
                transient_error,
            } => {
                push_invalidation_effect(effects, invalidate);
                if !invalidate.is_empty() {
                    self.org_read_model_syncs.clear_resting(&st.organization_id);
                    self.plan_organization_checks(host);
                    self.schedule_active_org_policy_warm(&st.organization_id);
                    self.note_shared_org_rotation_wanted(Some(st.organization_id), host.now_ms());
                } else if is_bg && transient_error {
                    self.schedule_bg_org_read_model_retry(
                        &st.organization_id,
                        st.bg_attempts,
                        st.bg_revocation,
                        host.now_ms(),
                    );
                } else if is_bg {
                    self.org_read_model_syncs.clear_resting(&st.organization_id);
                }
                if is_bg { None } else { Some(result) }
            }
        }
    }

    pub(crate) fn capture_admin_get(
        &self,
        now_ms: u64,
        path_and_query: &str,
    ) -> Result<HttpRequest, SyncError> {
        let clock = FixedClock(now_ms);
        let mut http = StepHttpPort::capture();
        let sync_client = self.build_step_sync_client(&mut http, &clock)?;
        let mut admin = AdminHttpClient::from_sync_client(sync_client);
        let res = admin.get_json(path_and_query, true);
        drop(admin);
        http.take_captured().ok_or_else(|| {
            res.err().unwrap_or_else(|| {
                SyncError::Protocol("failed to capture admin GET HTTP request".to_owned())
            })
        })
    }
}

/// Step outcome for one `syncReadModel` HTTP page delivery.
pub(crate) enum OrgReadModelPageOutcome {
    FetchNext(String),
    Finished {
        result: Value,
        invalidate: &'static [&'static str],
        transient_error: bool,
    },
}

/// Applies one fetched page result to an in-flight `OrgReadModelReconciler`.
///
/// A page that is older than a checkpoint another operation moved since the
/// request was sent (`overtaken`) starts the pass over, once, instead of being refused.
pub(crate) fn apply_org_read_model_page<H: EngineHostCallbacks>(
    host: &H,
    st: &mut OrgReadModelSyncOpState,
    page_result: Result<Value, SyncError>,
    overtaken: bool,
) -> OrgReadModelPageOutcome {
    let mut storage = HostStoragePort::new(host);
    let mut applied = st
        .reconciler
        .apply_page_result(&mut storage, page_result, &st.now_iso);
    if overtaken && applied.as_ref().is_err_and(is_rollback_refusal) {
        st.sent_at_epoch = None;
        applied =
            OrgReadModelReconciler::start(&mut storage, &st.organization_id, &st.requester_user_id)
                .map(|reconciler| {
                    let path_and_query = reconciler.next_request_path();
                    st.reconciler = reconciler;
                    OrgReadModelStep::FetchPage { path_and_query }
                });
    }
    match applied {
        Ok(OrgReadModelStep::FetchPage { path_and_query }) => {
            OrgReadModelPageOutcome::FetchNext(path_and_query)
        }
        Ok(OrgReadModelStep::Complete(outcome)) => OrgReadModelPageOutcome::Finished {
            result: encode_remote_workflow_result(
                "remoteOrgWorkflow",
                "syncReadModel",
                Some(st.workflow_id),
                true,
                encode_org_read_model_outcome(&outcome),
            ),
            invalidate: &["org-manager", "explorer", "system-monitor"],
            transient_error: false,
        },
        Err(err) => {
            let subject =
                tearleads_engine::sync::step_projection_checkpoints::KeyingIncidentSubject {
                    trust_domain: None,
                    operation: "principal.policy.recover",
                    object_kind: "principal",
                    object_id: Some(&st.organization_id),
                    organization_id: Some(&st.organization_id),
                };
            tearleads_engine::sync::step_projection_checkpoints::record_keying_security_incident(
                &mut storage,
                &subject,
                &err,
                &st.now_iso,
            );
            let transient_error = crate::sync::sync_org_realtime::is_retryable_bg_sync_error(&err);
            OrgReadModelPageOutcome::Finished {
                result: encode_remote_workflow_result(
                    "remoteOrgWorkflow",
                    "syncReadModel",
                    Some(st.workflow_id),
                    false,
                    encode_sync_error_payload(&err, false),
                ),
                invalidate: &[],
                transient_error,
            }
        }
    }
}

/// Executes a tape-driven org workflow against concrete engine ports.
#[allow(clippy::too_many_arguments)]
pub(crate) fn execute_org_workflow<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &OrgWorkflowSpec,
    now_ms: u64,
    now_iso: &str,
    last_ok_body: Option<&[u8]>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    match spec {
        OrgWorkflowSpec::SyncDataUsage {
            organization_id,
            requester_user_id,
        } => {
            let outcome = sync_organization_data_usage(
                storage,
                client,
                organization_id,
                requester_user_id,
                now_iso,
            )?;
            let data = match outcome {
                OrgDataUsageSyncOutcome::Synced(usage) => tearleads_engine::json_obj! {
                    "outcome": "synced",
                    "usage": encode_org_data_usage(&usage),
                },
                OrgDataUsageSyncOutcome::AccessDenied => {
                    tearleads_engine::json_obj! { "outcome": "access_denied" }
                }
            };
            Ok((data, vec!["org-manager", "system-monitor"]))
        }
        OrgWorkflowSpec::ListPendingBlobDeletions {
            organization_id,
            query,
        } => {
            let _page = list_organization_pending_blob_deletions(client, organization_id, query)?;
            Ok((parse_validated_json_body(last_ok_body)?, Vec::new()))
        }
        OrgWorkflowSpec::ListAccessiblePendingBlobDeletions {
            organization_id,
            query,
        } => {
            let _page = list_accessible_organization_pending_blob_deletions(
                client,
                organization_id,
                query,
            )?;
            Ok((parse_validated_json_body(last_ok_body)?, Vec::new()))
        }
        OrgWorkflowSpec::PolicyJournalRecover(recover) => recover_saved_change(
            storage,
            client,
            &recover.scope,
            &recover.signing_public_key,
            recover.read_model_cursor.as_deref(),
            now_iso,
        ),
        other => crate::org::commands_remote_org_mutations::execute_extended_org_workflow(
            storage, client, rng, held, executor, other, now_ms, now_iso,
        ),
    }
}

/// Encodes `OrgReadModelReconcileOutcome` for `syncReadModel` workflow completion.
pub(crate) fn encode_org_read_model_outcome(outcome: &OrgReadModelReconcileOutcome) -> Value {
    match outcome {
        OrgReadModelReconcileOutcome::Reconciled {
            pages_applied,
            snapshot,
        } => tearleads_engine::json_obj! {
                    "outcome": "reconciled",
                    "pagesApplied": pages_applied,
                    "snapshot": encode_org_read_model_snapshot(snapshot),
        },
        OrgReadModelReconcileOutcome::AccessDenied => {
            tearleads_engine::json_obj! { "outcome": "access_denied" }
        }
    }
}

fn encode_org_read_model_snapshot(snap: &OrgReadModelSnapshot) -> Value {
    tearleads_engine::json_obj! {
        "organizationId": &snap.state.organization_id,
        "cursor": &snap.state.cursor,
        "profileDocumentId": &snap.state.profile_document_id,
        "memberGroupId": &snap.state.member_group_id,
        "memberGroupStateHash": &snap.state.member_group_state_hash,
        "organizationStateHash": &snap.state.organization_state_hash,
        "organizationStateVersion": snap.state.organization_state_version,
        "organizationKeyEpoch": snap.state.organization_key_epoch,
        "organizationKeyFingerprint": &snap.state.organization_key_fingerprint,
        "organizationMemberCount": snap.state.organization_member_count,
        "directoryUserCount": snap.directory_users.len(),
        "groupCount": snap.groups.len(),
        "groupMemberCount": snap.group_members.len(),
        "grantCount": snap.grants.len(),
        "updatedAt": &snap.state.updated_at,
    }
}

fn encode_org_data_usage(usage: &OrganizationDataUsage) -> Value {
    let breakdown: Vec<Value> = usage
        .documents
        .breakdown
        .iter()
        .map(|b| {
            tearleads_engine::json_obj! {
                "category": b.category.as_str(),
                "byteLength": b.byte_length,
                "documentCount": b.document_count,
                "updateCount": b.update_count,
            }
        })
        .collect();
    tearleads_engine::json_obj! {
        "organizationId": &usage.organization_id,
        "blobs": tearleads_engine::json_obj! {
            "blobCount": usage.blobs.blob_count,
            "byteLength": usage.blobs.byte_length,
        },
        "documents": tearleads_engine::json_obj! {
            "breakdown": breakdown,
            "byteLength": usage.documents.byte_length,
            "documentCount": usage.documents.document_count,
            "updateCount": usage.documents.update_count,
        },
        "totalByteLength": usage.total_byte_length,
    }
}

/// Parses the validated raw HTTP response JSON body recorded by `TapeHttpPort`.
#[inline(never)]
pub(crate) fn parse_validated_json_body(last_ok_body: Option<&[u8]>) -> Result<Value, SyncError> {
    let bytes = last_ok_body
        .ok_or_else(|| SyncError::Protocol("missing validated HTTP response body".to_owned()))?;
    tearleads_engine::json_build::parse_json_slice(bytes)
        .map_err(|e| SyncError::Protocol(format!("failed to parse validated JSON body: {e}")))
}
