//! Stateful Protobuf handler implementation for `EngineOrgService`.

use std::collections::{BTreeMap, HashMap};

use tearleads_client::repos::identity_pins::get_bound_user_id_for_signing_key;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::intents::list_local_sync_notices;
use tearleads_client::repos::org_ops::read_org_sync_pause_state;
use tearleads_engine::admin::org_usage::measure_organization_device_data_usage;
use tearleads_engine::admin::policy_journal::{
    JournalReadResult, abandon_journaled_principal_mutation,
    discard_unreadable_journaled_principal_mutation, read_journaled_principal_mutation,
};
use tearleads_proto::engine::v1::{
    AbandonPolicyJournalRequest, AbandonPolicyJournalResponse, DeviceEnrollmentSummary,
    DiscardUnreadablePolicyJournalRequest, DiscardUnreadablePolicyJournalResponse,
    EngineOrgServiceHandler, GetBoundUserIdRequest, GetBoundUserIdResponse,
    GetDeviceEnrollmentRequest, GetDeviceEnrollmentResponse, GetOrgReadModelRequest,
    GetOrgReadModelResponse, GetOrganizationRootRequest, GetOrganizationRootResponse,
    GetPolicyJournalStatusRequest, GetPolicyJournalStatusResponse, ListLocalIntentsRequest,
    ListLocalIntentsResponse, ListLocalOrganizationsRequest, ListLocalOrganizationsResponse,
    ListLocalSyncNoticesRequest, ListLocalSyncNoticesResponse, ListOrgSyncPausesRequest,
    ListOrgSyncPausesResponse, ListSecurityIncidentsRequest, ListSecurityIncidentsResponse,
    LocalOrganizationSummary, MeasureOrgDeviceDataUsageRequest, MeasureOrgDeviceDataUsageResponse,
    OrgDeviceBlobsUsage, OrgDeviceDocumentUsageBreakdown, OrgDeviceDocumentsUsage,
    PolicyJournalEmpty, PolicyJournalPending, PolicyJournalUnreadable,
    RecordSecurityIncidentRequest, RecordSecurityIncidentResponse,
    SetIdentityAccountBindingRequest, SetIdentityAccountBindingResponse, SetOrgSyncPauseRequest,
    SetOrgSyncPauseResponse, get_policy_journal_status_response,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_bootstrap::set_identity_account_binding_core;
use crate::commands_org::{
    RecordSecurityIncidentCoreInput, get_device_enrollment_core, list_local_intents_core,
    record_security_incident_core, set_org_sync_pause_core,
};
use crate::commands_org_read_model::{get_org_read_model_core, list_local_organizations_core};
use crate::commands_session_root::get_organization_root_core;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_containers_recovery::usize_to_u64;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_limit,
    validate_opt_non_empty,
};
use crate::proto_org_encode::{
    decode_authored_mutation_proto, decode_journal_scope_proto, decode_pin_provenance,
    encode_authored_mutation_proto, encode_local_intent_proto, encode_local_sync_notice_proto,
    encode_org_read_model_proto, encode_pin_provenance, encode_security_incident_proto,
    encode_unreadable_reason_proto, encode_usage_category,
};

fn require_non_empty_bytes<'a>(bytes: &'a [u8], field: &str) -> Result<&'a [u8], EngineProtoError> {
    if bytes.is_empty() {
        return Err(EngineProtoError::invalid_argument(format!(
            "missing required non-empty bytes field '{field}'"
        )));
    }
    Ok(bytes)
}

impl<H: EngineHostCallbacks> EngineOrgServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn get_bound_user_id(
        &mut self,
        request: GetBoundUserIdRequest,
    ) -> Result<GetBoundUserIdResponse, Self::Error> {
        let trust_domain =
            require_non_empty(&request.identity_trust_domain, "identityTrustDomain")?;
        let signing_fp =
            require_non_empty(&request.signing_key_fingerprint, "signingKeyFingerprint")?;
        let mut storage = HostStoragePort::new(self.host);
        let user_id = get_bound_user_id_for_signing_key(&mut storage, trust_domain, signing_fp)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        Ok(GetBoundUserIdResponse { user_id })
    }

    fn set_identity_account_binding(
        &mut self,
        request: SetIdentityAccountBindingRequest,
    ) -> Result<SetIdentityAccountBindingResponse, Self::Error> {
        let trust_domain =
            require_non_empty(&request.identity_trust_domain, "identityTrustDomain")?;
        let user_id = require_non_empty(&request.user_id, "userId")?;
        let signing_pk = require_non_empty_bytes(&request.signing_public_key, "signingPublicKey")?;
        let enc_pk =
            require_non_empty_bytes(&request.encapsulation_public_key, "encapsulationPublicKey")?;
        let provenance = decode_pin_provenance(request.provenance)?;
        let first_seen_at =
            validate_opt_non_empty(request.first_seen_at.as_deref(), "firstSeenAt")?;
        let saved = set_identity_account_binding_core(
            self.host,
            trust_domain,
            user_id,
            signing_pk,
            enc_pk,
            provenance,
            first_seen_at,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        if let Some(sync) = self.state.sync.as_mut() {
            // A served root waits for this pin.
            sync.engine.request_local_intents_replay();
        }
        // The pin may also be what a root verified earlier has waited for.
        self.state
            .bump_slices(&[SliceId::Runtime, SliceId::Explorer, SliceId::SystemMonitor]);
        Ok(SetIdentityAccountBindingResponse {
            identity_trust_domain: saved.identity_trust_domain,
            user_id: saved.user_id,
            signing_key_fingerprint: saved.signing_key_fingerprint,
            encapsulation_key_fingerprint: saved.encapsulation_key_fingerprint,
            provenance: encode_pin_provenance(saved.provenance),
            first_seen_at: saved.first_seen_at,
        })
    }

    fn get_organization_root(
        &mut self,
        request: GetOrganizationRootRequest,
    ) -> Result<GetOrganizationRootResponse, Self::Error> {
        get_organization_root_core(self.host, &request)
    }

    fn list_local_organizations(
        &mut self,
        request: ListLocalOrganizationsRequest,
    ) -> Result<ListLocalOrganizationsResponse, Self::Error> {
        let requester =
            validate_opt_non_empty(request.requester_user_id.as_deref(), "requesterUserId")?;
        let rows = list_local_organizations_core(self.host, requester)
            .map_err(EngineProtoError::from_cmd_err)?;
        let organizations = rows
            .into_iter()
            .map(|e| LocalOrganizationSummary {
                organization_id: e.organization_id,
                paused: e.paused,
                profile_document_id: e.profile_document_id,
                member_group_id: e.member_group_id,
                organization_state_version: e.organization_state_version,
                organization_key_epoch: e.organization_key_epoch,
                organization_member_count: e.organization_member_count,
                container_count: e.container_count,
                applied_cursor: e.applied_cursor,
                updated_at: e.updated_at,
            })
            .collect();
        Ok(ListLocalOrganizationsResponse { organizations })
    }

    fn get_org_read_model(
        &mut self,
        request: GetOrgReadModelRequest,
    ) -> Result<GetOrgReadModelResponse, Self::Error> {
        let org_id = require_non_empty(&request.organization_id, "organizationId")?;
        let requester =
            validate_opt_non_empty(request.requester_user_id.as_deref(), "requesterUserId")?;
        let rm = get_org_read_model_core(self.host, org_id, requester)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(GetOrgReadModelResponse {
            read_model: Some(encode_org_read_model_proto(rm)),
        })
    }

    fn list_org_sync_pauses(
        &mut self,
        _request: ListOrgSyncPausesRequest,
    ) -> Result<ListOrgSyncPausesResponse, Self::Error> {
        let mut storage = HostStoragePort::new(self.host);
        let pauses = read_org_sync_pause_state(&mut storage)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let paused_organization_ids = pauses.paused.into_iter().collect();
        let resume_resets: HashMap<String, String> = pauses.resume_resets.into_iter().collect();
        Ok(ListOrgSyncPausesResponse {
            paused_organization_ids,
            resume_resets,
        })
    }

    fn set_org_sync_pause(
        &mut self,
        request: SetOrgSyncPauseRequest,
    ) -> Result<SetOrgSyncPauseResponse, Self::Error> {
        let org_id = require_non_empty(&request.organization_id, "organizationId")?;
        let resume_nonce = validate_opt_non_empty(request.resume_nonce.as_deref(), "resumeNonce")?;
        let paused_count =
            set_org_sync_pause_core(self.host, self.state, org_id, request.paused, resume_nonce)
                .map_err(EngineProtoError::from_cmd_err)?;
        self.state.bump_slices(&[
            SliceId::Runtime,
            SliceId::OrgManager,
            SliceId::SyncQueues,
            SliceId::SystemMonitor,
        ]);
        Ok(SetOrgSyncPauseResponse {
            organization_id: org_id.to_owned(),
            paused: request.paused,
            paused_count: usize_to_u64(paused_count),
        })
    }

    fn list_local_intents(
        &mut self,
        request: ListLocalIntentsRequest,
    ) -> Result<ListLocalIntentsResponse, Self::Error> {
        let lane = validate_opt_non_empty(request.lane.as_deref(), "lane")?;
        let status = validate_opt_non_empty(request.status.as_deref(), "status")?;
        let limit = validate_opt_limit(request.limit, "limit", 200, 1000)?;
        let rows = list_local_intents_core(self.host, lane, status, limit)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(ListLocalIntentsResponse {
            intents: rows.into_iter().map(encode_local_intent_proto).collect(),
        })
    }

    fn list_local_sync_notices(
        &mut self,
        _request: ListLocalSyncNoticesRequest,
    ) -> Result<ListLocalSyncNoticesResponse, Self::Error> {
        let mut storage = HostStoragePort::new(self.host);
        let notices = list_local_sync_notices(&mut storage)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        Ok(ListLocalSyncNoticesResponse {
            notices: notices
                .into_iter()
                .map(encode_local_sync_notice_proto)
                .collect(),
        })
    }

    fn list_security_incidents(
        &mut self,
        request: ListSecurityIncidentsRequest,
    ) -> Result<ListSecurityIncidentsResponse, Self::Error> {
        let limit = validate_opt_limit(request.limit, "limit", 100, 1000)?;
        let mut storage = HostStoragePort::new(self.host);
        let incidents = list_security_incidents(&mut storage, limit)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        Ok(ListSecurityIncidentsResponse {
            incidents: incidents
                .iter()
                .map(encode_security_incident_proto)
                .collect(),
        })
    }

    fn record_security_incident(
        &mut self,
        request: RecordSecurityIncidentRequest,
    ) -> Result<RecordSecurityIncidentResponse, Self::Error> {
        let code = require_non_empty(&request.code, "code")?.to_owned();
        let operation = require_non_empty(&request.operation, "operation")?.to_owned();
        let object_kind = require_non_empty(&request.object_kind, "objectKind")?.to_owned();
        let object_id =
            validate_opt_non_empty(request.object_id.as_deref(), "objectId")?.map(str::to_owned);
        let organization_id =
            validate_opt_non_empty(request.organization_id.as_deref(), "organizationId")?
                .map(str::to_owned);
        let trust_domain = validate_opt_non_empty(request.trust_domain.as_deref(), "trustDomain")?
            .map(str::to_owned);
        let detected_at = validate_opt_non_empty(request.detected_at.as_deref(), "detectedAt")?
            .map(str::to_owned);
        let last_detected_at =
            validate_opt_non_empty(request.last_detected_at.as_deref(), "lastDetectedAt")?
                .map(str::to_owned);
        let evidence_hashes: BTreeMap<String, String> =
            tearleads_core::canonical::collect_btree_map(request.evidence_hashes);
        let occurrence_count = request.occurrence_count.unwrap_or(1);
        let persisted = record_security_incident_core(
            self.host,
            RecordSecurityIncidentCoreInput {
                code,
                operation,
                object_kind,
                object_id,
                organization_id,
                trust_domain,
                evidence_hashes,
                detected_at,
                last_detected_at,
                occurrence_count,
            },
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        self.state.bump_slices(&[SliceId::SystemMonitor]);
        Ok(RecordSecurityIncidentResponse {
            incident: persisted.as_ref().map(encode_security_incident_proto),
        })
    }

    fn get_device_enrollment(
        &mut self,
        request: GetDeviceEnrollmentRequest,
    ) -> Result<GetDeviceEnrollmentResponse, Self::Error> {
        let trust_domain =
            require_non_empty(&request.identity_trust_domain, "identityTrustDomain")?;
        let enrollment = get_device_enrollment_core(self.host, trust_domain, &request.user_id)
            .map_err(EngineProtoError::from_cmd_err)?
            .map(|c| {
                let e = c.record;
                DeviceEnrollmentSummary {
                    identity_trust_domain: e.identity_trust_domain,
                    user_id: e.user_id,
                    status: e.status.as_str().to_owned(),
                    device_id: e.device_id,
                    signing_public_key: e.signing_public_key,
                    encapsulation_public_key: e.encapsulation_public_key,
                    chain_version: e.chain_version,
                    chain_state_hash: e.chain_state_hash,
                    key_epoch_count: usize_to_u64(c.key_epoch_count),
                    key_rotation_marked: c.key_rotation_marked,
                    contacts_system_slot_v2: c.contacts_system_slot_v2,
                    updated_at: e.updated_at,
                }
            });
        Ok(GetDeviceEnrollmentResponse { enrollment })
    }

    fn measure_org_device_data_usage(
        &mut self,
        request: MeasureOrgDeviceDataUsageRequest,
    ) -> Result<MeasureOrgDeviceDataUsageResponse, Self::Error> {
        let organization_id = require_non_empty(&request.organization_id, "organizationId")?;
        let mut storage = HostStoragePort::new(self.host);
        let usage = measure_organization_device_data_usage(&mut storage, organization_id)
            .map_err(|e| EngineProtoError::from_cmd_err(("org_error", e.to_string())))?;
        let breakdown = usage
            .documents
            .breakdown
            .iter()
            .map(|b| OrgDeviceDocumentUsageBreakdown {
                category: encode_usage_category(b.category),
                byte_length: b.byte_length,
                document_count: b.document_count,
            })
            .collect();
        Ok(MeasureOrgDeviceDataUsageResponse {
            organization_id: usage.organization_id,
            documents: Some(OrgDeviceDocumentsUsage {
                breakdown,
                byte_length: usage.documents.byte_length,
                document_count: usage.documents.document_count,
            }),
            blobs: Some(OrgDeviceBlobsUsage {
                blob_count: usage.blobs.blob_count,
                byte_length: usage.blobs.byte_length,
            }),
            total_byte_length: usage.total_byte_length,
        })
    }

    fn get_policy_journal_status(
        &mut self,
        request: GetPolicyJournalStatusRequest,
    ) -> Result<GetPolicyJournalStatusResponse, Self::Error> {
        let scope = decode_journal_scope_proto(request.scope.as_ref())?;
        let signing_pk = require_non_empty_bytes(&request.signing_public_key, "signingPublicKey")?;
        let mut storage = HostStoragePort::new(self.host);
        let res = read_journaled_principal_mutation(&mut storage, &scope, signing_pk)
            .map_err(|err| map_policy_journal_err(&err))?;
        let outcome = match res {
            JournalReadResult::Empty => {
                get_policy_journal_status_response::Outcome::Empty(PolicyJournalEmpty {})
            }
            JournalReadResult::Pending(mutation) => {
                get_policy_journal_status_response::Outcome::Pending(PolicyJournalPending {
                    mutation: Some(encode_authored_mutation_proto(&mutation)?),
                })
            }
            JournalReadResult::Unreadable { record_id, reason } => {
                get_policy_journal_status_response::Outcome::Unreadable(PolicyJournalUnreadable {
                    record_id,
                    reason: encode_unreadable_reason_proto(reason),
                })
            }
        };
        Ok(GetPolicyJournalStatusResponse {
            outcome: Some(outcome),
        })
    }

    fn abandon_policy_journal(
        &mut self,
        request: AbandonPolicyJournalRequest,
    ) -> Result<AbandonPolicyJournalResponse, Self::Error> {
        let scope = decode_journal_scope_proto(request.scope.as_ref())?;
        let signing_pk = require_non_empty_bytes(&request.signing_public_key, "signingPublicKey")?;
        let expected = decode_authored_mutation_proto(request.expected_mutation.as_ref())?;
        let mut storage = HostStoragePort::new(self.host);
        let abandoned = abandon_journaled_principal_mutation(
            &mut storage,
            &scope,
            signing_pk,
            &expected,
            request.acknowledge_unknown_outcome,
        )
        .map_err(|err| map_policy_journal_err(&err))?;
        if abandoned {
            self.state
                .bump_slices(&[SliceId::OrgManager, SliceId::SystemMonitor]);
        }
        Ok(AbandonPolicyJournalResponse { abandoned })
    }

    fn discard_unreadable_policy_journal(
        &mut self,
        request: DiscardUnreadablePolicyJournalRequest,
    ) -> Result<DiscardUnreadablePolicyJournalResponse, Self::Error> {
        let scope = decode_journal_scope_proto(request.scope.as_ref())?;
        let signing_pk = require_non_empty_bytes(&request.signing_public_key, "signingPublicKey")?;
        let expected_record_id =
            require_non_empty(&request.expected_record_id, "expectedRecordId")?;
        let mut storage = HostStoragePort::new(self.host);
        let discarded = discard_unreadable_journaled_principal_mutation(
            &mut storage,
            &scope,
            signing_pk,
            expected_record_id,
            request.acknowledge_unknown_outcome,
        )
        .map_err(|err| map_policy_journal_err(&err))?;
        if discarded {
            self.state
                .bump_slices(&[SliceId::OrgManager, SliceId::SystemMonitor]);
        }
        Ok(DiscardUnreadablePolicyJournalResponse { discarded })
    }
}

fn map_policy_journal_err(err: &tearleads_engine::sync::SyncError) -> EngineProtoError {
    use tearleads_engine::sync::SyncError;
    let tag = match err {
        SyncError::Repo(_) | SyncError::Port(_) | SyncError::Blob(_) | SyncError::Crdt(_) => {
            "repo_error"
        }
        _ => "policy_journal_error",
    };
    EngineProtoError::from_cmd_err((tag, err.to_string()))
}
