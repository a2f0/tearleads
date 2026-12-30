//! Shared Protobuf encoders and decoders for `EngineOrgService`.

use std::collections::HashMap;

use serde_json::Value;
use tearleads_client::repos::identity_pins::{IdentityPinProvenance, TrustedUserIdentityPin};
use tearleads_client::repos::incidents::SecurityIncidentRecord;
use tearleads_client::repos::intents::{LocalIntentHold, LocalIntentRecord, LocalSyncNoticeRecord};
use tearleads_client::repos::org_read_model::OrgContainerGrantSubject;
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::org_usage::OrganizationDocumentUsageCategory;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation, DeviceSignerScope, PrincipalMutationJournalScope,
    UnreadableJournalReason,
};
use tearleads_engine::admin::roster_vouching::pin_bundle_fingerprint;
use tearleads_proto::engine::v1::{
    AuthoredPrincipalMutation as ProtoAuthoredPrincipalMutation,
    AuthoredPrincipalMutationKind as ProtoMutationKind,
    IdentityPinProvenance as ProtoPinProvenance, LocalIntentSummary, LocalSyncNoticeSummary,
    OrgContainerGrantSummary, OrgDataUsageCategoryBreakdown, OrgDataUsageSummary,
    OrgDeviceDocumentUsageCategory, OrgDirectoryUserSummary, OrgGroupMemberSummary,
    OrgGroupSummary, OrgReadModel, OrgStateSummary, PolicyJournalScope as ProtoPolicyJournalScope,
    SecurityIncidentSummary, SetIdentityAccountBindingResponse, UnreadablePolicyJournalReason,
};

use crate::org::commands_org_read_model::OrgReadModelCore;
use crate::proto_dispatch::{EngineProtoError, require_non_empty};

pub(crate) fn decode_pin_provenance(raw: i32) -> Result<IdentityPinProvenance, EngineProtoError> {
    match ProtoPinProvenance::try_from(raw) {
        Ok(ProtoPinProvenance::Self_) => Ok(IdentityPinProvenance::SelfPin),
        Ok(ProtoPinProvenance::Observed) => Ok(IdentityPinProvenance::Observed),
        Ok(ProtoPinProvenance::Link) => Ok(IdentityPinProvenance::Link),
        Ok(ProtoPinProvenance::Unspecified) | Err(_) => Err(EngineProtoError::invalid_argument(
            format!("unsupported identity pin provenance '{raw}'"),
        )),
    }
}

/// The binding, with the fingerprint that an identity link to its user names.
pub(crate) fn encode_identity_account_binding(
    pin: TrustedUserIdentityPin,
) -> Result<SetIdentityAccountBindingResponse, EngineProtoError> {
    let bundle_fingerprint = pin_bundle_fingerprint(&pin.identity_trust_domain, &pin)
        .map_err(|err| EngineProtoError::from_cmd_err(("crypto_error", err.to_string())))?;
    Ok(SetIdentityAccountBindingResponse {
        identity_trust_domain: pin.identity_trust_domain,
        user_id: pin.user_id,
        signing_key_fingerprint: pin.signing_key_fingerprint,
        encapsulation_key_fingerprint: pin.encapsulation_key_fingerprint,
        provenance: encode_pin_provenance(pin.provenance),
        first_seen_at: pin.first_seen_at,
        bundle_fingerprint,
    })
}

fn encode_pin_provenance(prov: IdentityPinProvenance) -> i32 {
    match prov {
        IdentityPinProvenance::Observed => ProtoPinProvenance::Observed.into(),
        IdentityPinProvenance::Link => ProtoPinProvenance::Link.into(),
        IdentityPinProvenance::SelfPin => ProtoPinProvenance::Self_.into(),
    }
}

pub(crate) fn encode_usage_category(cat: OrganizationDocumentUsageCategory) -> i32 {
    match cat {
        OrganizationDocumentUsageCategory::ContainerMetadata => {
            OrgDeviceDocumentUsageCategory::ContainerMetadata.into()
        }
        OrganizationDocumentUsageCategory::RosterProfiles => {
            OrgDeviceDocumentUsageCategory::RosterProfiles.into()
        }
        OrganizationDocumentUsageCategory::OrganizationMetadata => {
            OrgDeviceDocumentUsageCategory::OrganizationMetadata.into()
        }
        OrganizationDocumentUsageCategory::User => OrgDeviceDocumentUsageCategory::User.into(),
    }
}

pub(crate) fn encode_local_intent_proto(r: LocalIntentRecord) -> LocalIntentSummary {
    let (hold_kind, hold_since) = match r.hold {
        LocalIntentHold::None => (None, None),
        LocalIntentHold::Held { kind, since } => (Some(kind), Some(since)),
    };
    LocalIntentSummary {
        id: r.id,
        lane: r.lane.as_str().to_owned(),
        intent_type: r.intent_type,
        subject_id: r.subject_id,
        local_id: r.local_id,
        target_container_id: r.target_container_id,
        source_container_id: r.source_container_id,
        sync_status: r.sync_status.as_str().to_owned(),
        hold_kind,
        hold_since,
        failure_code: r.failure_code,
        last_error: r.last_error,
        created_at: r.created_at,
        updated_at: r.updated_at,
        last_attempted_at: r.last_attempted_at,
    }
}

pub(crate) fn encode_local_sync_notice_proto(n: LocalSyncNoticeRecord) -> LocalSyncNoticeSummary {
    LocalSyncNoticeSummary {
        id: n.id,
        kind: n.kind,
        organization_id: n.organization_id,
        object_id: n.object_id,
        refusal_code: n.refusal_code,
        message: n.message,
        created_at: n.created_at,
    }
}

fn parse_evidence_hashes_map(raw_json: &str) -> HashMap<String, String> {
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw_json) else {
        return HashMap::new();
    };
    map.into_iter()
        .filter_map(|(k, v)| match v {
            Value::String(s) => Some((k, s)),
            _ => None,
        })
        .collect()
}

fn parse_usage_category_str(raw: &str) -> Option<i32> {
    let cat = match raw {
        "containerMetadata" => OrgDeviceDocumentUsageCategory::ContainerMetadata,
        "rosterProfiles" => OrgDeviceDocumentUsageCategory::RosterProfiles,
        "organizationMetadata" => OrgDeviceDocumentUsageCategory::OrganizationMetadata,
        "user" => OrgDeviceDocumentUsageCategory::User,
        _ => return None,
    };
    Some(cat.into())
}

fn parse_category_breakdown_list(raw_json: &str) -> Vec<OrgDataUsageCategoryBreakdown> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw_json) else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            let category = obj
                .get("category")
                .and_then(Value::as_str)
                .and_then(parse_usage_category_str)?;
            Some(OrgDataUsageCategoryBreakdown {
                category,
                byte_length: obj.get("byteLength").and_then(Value::as_u64).unwrap_or(0),
                document_count: obj
                    .get("documentCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                update_count: obj.get("updateCount").and_then(Value::as_u64).unwrap_or(0),
            })
        })
        .collect()
}

pub(crate) fn encode_security_incident_proto(
    i: &SecurityIncidentRecord,
) -> SecurityIncidentSummary {
    SecurityIncidentSummary {
        id: i.id.clone(),
        trust_domain: i.trust_domain.clone(),
        code: i.code.clone(),
        operation: i.operation.clone(),
        object_kind: i.object_kind.clone(),
        object_id: i.object_id.clone(),
        organization_id: i.organization_id.clone(),
        evidence_hashes: parse_evidence_hashes_map(&i.evidence_hashes_json),
        detected_at: i.detected_at.clone(),
        last_detected_at: i.last_detected_at.clone(),
        occurrence_count: i.occurrence_count,
    }
}

fn encode_org_directory_user_proto(
    u: tearleads_client::repos::org_read_model::OrgDirectoryUserRow,
    display_name: Option<String>,
) -> OrgDirectoryUserSummary {
    OrgDirectoryUserSummary {
        user_id: u.user_id,
        created_at: u.created_at,
        signing_key_fingerprint: Some(u.signing_key_fingerprint),
        encapsulation_key_fingerprint: Some(u.encapsulation_key_fingerprint),
        is_personal_organization_owner: u.is_personal_organization_owner,
        status: u.status.as_str().to_owned(),
        profile_document_id: u.profile_document_id,
        joined_at: Some(u.joined_at),
        updated_at: u.updated_at,
        disabled_at: u.disabled_at,
        disabled_by_user_id: u.disabled_by_user_id,
        leave_request: u.leave_request,
        two_factor_required: u.two_factor_required,
        display_name,
    }
}

fn encode_org_grant_proto(
    g: tearleads_client::repos::org_read_model::OrgContainerGrantRow,
    folder_names: &StringMap<String>,
    group_names: &StringMap<String>,
) -> OrgContainerGrantSummary {
    let (signing_key_fingerprint, group_name) = match &g.subject {
        OrgContainerGrantSubject::User {
            signing_key_fingerprint,
            ..
        } => (signing_key_fingerprint.clone(), None),
        OrgContainerGrantSubject::Group { id } => (None, group_names.get(id).cloned()),
    };
    OrgContainerGrantSummary {
        container_name: folder_names.get(&g.container_id).cloned(),
        group_name,
        container_id: g.container_id,
        created_at: g.created_at,
        metadata_access_epoch: g.metadata_access_epoch,
        metadata_access_state_hash: g.metadata_access_state_hash,
        metadata_document_id: g.metadata_document_id,
        subject_type: g.subject.subject_type().to_owned(),
        subject_id: g.subject.subject_id().to_owned(),
        signing_key_fingerprint,
        access_level: g.access_level,
        depth: g.depth,
        is_builtin: g.is_builtin,
        parent_id: g.parent_id,
        updated_at: g.updated_at,
    }
}

pub(crate) fn encode_org_read_model_proto(mut rm: OrgReadModelCore) -> OrgReadModel {
    let mut group_names = StringMap::new();
    if let Some(state) = &rm.state {
        // Somebody who may not list the groups still sees what the members can open.
        let _ = group_names.insert(state.member_group_id.clone(), "Members".to_owned());
    }
    let state = rm.state.take().map(|s| OrgStateSummary {
        organization_id: s.organization_id,
        cursor: Some(s.cursor),
        profile_document_id: s.profile_document_id,
        member_group_id: Some(s.member_group_id),
        member_group_state_hash: Some(s.member_group_state_hash),
        organization_state_hash: Some(s.organization_state_hash),
        organization_state_version: Some(s.organization_state_version),
        organization_key_epoch: Some(s.organization_key_epoch),
        organization_key_fingerprint: Some(s.organization_key_fingerprint),
        organization_member_count: Some(s.organization_member_count),
        updated_at: s.updated_at,
    });
    let mut directory_display_names = std::mem::take(&mut rm.directory_display_names);
    let directory_users = std::mem::take(&mut rm.directory_users)
        .into_iter()
        .map(|u| {
            let display_name = directory_display_names.remove(&u.user_id);
            encode_org_directory_user_proto(u, display_name)
        })
        .collect();
    let groups = std::mem::take(&mut rm.groups)
        .into_iter()
        .map(|g| {
            let (name, name_unreadable) = rm.shown_name(&g);
            let _ = group_names.insert(g.group_id.clone(), name.clone());
            OrgGroupSummary {
                group_id: g.group_id,
                name,
                name_unreadable,
                is_builtin: g.is_builtin,
                state_hash: g.verified_state.as_ref().map(|v| v.state_hash.clone()),
                state_version: g.verified_state.as_ref().map(|v| v.state_version),
                key_epoch: g.verified_state.as_ref().map(|v| v.key_epoch),
                key_fingerprint: g.verified_state.as_ref().map(|v| v.key_fingerprint.clone()),
                member_count: g.verified_state.as_ref().map(|v| v.member_count),
                members_state_hash: g.members_state_hash,
                created_at: g.created_at,
            }
        })
        .collect();
    let group_members = rm
        .group_members
        .into_iter()
        .map(|m| OrgGroupMemberSummary {
            group_id: m.group_id,
            user_id: m.user_id,
            state_hash: Some(m.state_hash),
            role: m.role.as_str().to_owned(),
        })
        .collect();
    let grants = rm.grants.into_iter();
    let grants = grants
        .map(|grant| encode_org_grant_proto(grant, &rm.folder_names, &group_names))
        .collect();
    let data_usage = rm.data_usage.map(|u| OrgDataUsageSummary {
        projection_version: u.projection_version,
        blob_count: u.blob_count,
        blob_byte_length: u.blob_byte_length,
        document_byte_length: u.document_byte_length,
        document_count: u.document_count,
        document_update_count: u.document_update_count,
        total_byte_length: u.total_byte_length,
        category_breakdown: parse_category_breakdown_list(&u.category_breakdown_json),
        refreshed_at: u.refreshed_at,
    });
    OrgReadModel {
        organization_id: rm.organization_id,
        paused: rm.paused,
        applied_cursor: rm.applied_cursor,
        state,
        directory_users,
        groups,
        group_members,
        grants,
        data_usage,
        requester_is_admin: rm.requester_is_admin,
    }
}

pub(crate) fn decode_journal_scope_proto(
    scope: Option<&ProtoPolicyJournalScope>,
) -> Result<PrincipalMutationJournalScope, EngineProtoError> {
    let s = scope
        .ok_or_else(|| EngineProtoError::invalid_argument("missing required 'scope' object"))?;
    let device_signer = match &s.device_signer {
        None => None,
        Some(ds) => Some(DeviceSignerScope {
            device_id: require_non_empty(&ds.device_id, "deviceId")?.to_owned(),
            fingerprint: require_non_empty(&ds.fingerprint, "fingerprint")?.to_owned(),
        }),
    };
    Ok(PrincipalMutationJournalScope {
        identity_trust_domain: require_non_empty(&s.identity_trust_domain, "identityTrustDomain")?
            .to_owned(),
        organization_id: require_non_empty(&s.organization_id, "organizationId")?.to_owned(),
        user_id: require_non_empty(&s.user_id, "userId")?.to_owned(),
        signing_fingerprint: require_non_empty(&s.signing_fingerprint, "signingFingerprint")?
            .to_owned(),
        device_signer,
    })
}

pub(crate) fn decode_authored_mutation_proto(
    raw: Option<&ProtoAuthoredPrincipalMutation>,
) -> Result<AuthoredPrincipalMutation, EngineProtoError> {
    let m =
        raw.ok_or_else(|| EngineProtoError::invalid_argument("missing 'expectedMutation' object"))?;
    let group_id = require_non_empty(&m.group_id, "groupId")?.to_owned();
    let request: serde_json::Value = serde_json::from_str(&m.request_json).map_err(|err| {
        EngineProtoError::invalid_argument(format!("invalid 'requestJson': {err}"))
    })?;
    if !request.is_object() {
        return Err(EngineProtoError::invalid_argument(
            "'request' must be a JSON object",
        ));
    }
    match ProtoMutationKind::try_from(m.kind) {
        Ok(ProtoMutationKind::Compound) => {
            Ok(AuthoredPrincipalMutation::Compound { group_id, request })
        }
        Ok(ProtoMutationKind::GroupCreate) => {
            Ok(AuthoredPrincipalMutation::GroupCreate { group_id, request })
        }
        Ok(ProtoMutationKind::GroupDelete) => {
            Ok(AuthoredPrincipalMutation::GroupDelete { group_id, request })
        }
        _ => Err(EngineProtoError::invalid_argument(format!(
            "unknown authored principal mutation kind '{}'",
            m.kind
        ))),
    }
}

pub(crate) fn encode_authored_mutation_proto(
    mutation: &AuthoredPrincipalMutation,
) -> Result<ProtoAuthoredPrincipalMutation, EngineProtoError> {
    let (kind, group_id, request) = match mutation {
        AuthoredPrincipalMutation::Compound { group_id, request } => {
            (ProtoMutationKind::Compound, group_id, request)
        }
        AuthoredPrincipalMutation::GroupCreate { group_id, request } => {
            (ProtoMutationKind::GroupCreate, group_id, request)
        }
        AuthoredPrincipalMutation::GroupDelete { group_id, request } => {
            (ProtoMutationKind::GroupDelete, group_id, request)
        }
    };
    let request_json = serde_json::to_string(request)
        .map_err(|err| EngineProtoError::from_cmd_err(("encode_error", err.to_string())))?;
    Ok(ProtoAuthoredPrincipalMutation {
        kind: kind.into(),
        group_id: group_id.clone(),
        request_json,
    })
}

pub(crate) fn encode_unreadable_reason_proto(reason: UnreadableJournalReason) -> i32 {
    match reason {
        UnreadableJournalReason::Authentication => {
            UnreadablePolicyJournalReason::Authentication.into()
        }
        UnreadableJournalReason::Format => UnreadablePolicyJournalReason::Format.into(),
    }
}

pub(crate) fn map_policy_journal_err(err: &tearleads_engine::sync::SyncError) -> EngineProtoError {
    use tearleads_engine::sync::SyncError;
    if err.is_storage_full() {
        return EngineProtoError::from_cmd_err(("storage_full", err.to_string()));
    }
    let tag = match err {
        SyncError::Repo(_) | SyncError::Port(_) | SyncError::Blob(_) | SyncError::Crdt(_) => {
            "repo_error"
        }
        _ => "policy_journal_error",
    };
    EngineProtoError::from_cmd_err((tag, err.to_string()))
}
