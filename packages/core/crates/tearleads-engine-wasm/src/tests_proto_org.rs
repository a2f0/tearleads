//! End-to-end Rust tests for stateful `EngineOrgService` Protobuf RPCs.

use std::collections::HashMap;

use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    AbandonPolicyJournalRequest, AbandonPolicyJournalResponse, AuthoredPrincipalMutation,
    AuthoredPrincipalMutationKind, DiscardUnreadablePolicyJournalRequest,
    DiscardUnreadablePolicyJournalResponse, GetBoundUserIdRequest, GetBoundUserIdResponse,
    GetDeviceEnrollmentRequest, GetDeviceEnrollmentResponse, GetOrgReadModelRequest,
    GetOrgReadModelResponse, GetPolicyJournalStatusRequest, GetPolicyJournalStatusResponse,
    IdentityPinProvenance, ListLocalIntentsRequest, ListLocalIntentsResponse,
    ListLocalOrganizationsRequest, ListLocalOrganizationsResponse, ListLocalSyncNoticesRequest,
    ListLocalSyncNoticesResponse, ListOrgSyncPausesRequest, ListOrgSyncPausesResponse,
    ListSecurityIncidentsRequest, ListSecurityIncidentsResponse, MeasureOrgDeviceDataUsageRequest,
    MeasureOrgDeviceDataUsageResponse, PolicyJournalScope, RecordSecurityIncidentRequest,
    RecordSecurityIncidentResponse, SetIdentityAccountBindingRequest,
    SetIdentityAccountBindingResponse, SetOrgSyncPauseRequest, SetOrgSyncPauseResponse,
    get_policy_journal_status_response,
};
use tearleads_proto::v1::ErrorCode;
use tearleads_viewmodels::slice::SliceId;

use crate::tests_proto_containers::{TestRes, boot_root};
use crate::tests_proto_dispatch::ProtoHarness;

fn org_rpc(op: &str) -> String {
    format!("tearleads.engine.v1.EngineOrgService/{op}")
}

#[test]
fn org_service_identity_binding_and_equivocation() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let (sig_pk, _) = ml_dsa87_keygen(&[0x11_u8; 32])?;
    let (enc_pk, _) = ml_kem1024_keygen(&[0x22_u8; 64])?;
    let (other_enc_pk, _) = ml_kem1024_keygen(&[0x33_u8; 64])?;
    let sig_fp = hex_lower(&sha256_bytes(&sig_pk));

    let missing_bound: GetBoundUserIdResponse = h.call(
        &org_rpc("GetBoundUserId"),
        &GetBoundUserIdRequest {
            identity_trust_domain: "api.example".to_owned(),
            signing_key_fingerprint: sig_fp.clone(),
        },
    )?;
    assert!(missing_bound.user_id.is_none());

    let runtime_rev = h.state.slice_revision(SliceId::Runtime).0;
    let bound: SetIdentityAccountBindingResponse = h.call(
        &org_rpc("SetIdentityAccountBinding"),
        &SetIdentityAccountBindingRequest {
            identity_trust_domain: "api.example".to_owned(),
            user_id: "user-1".to_owned(),
            signing_public_key: sig_pk.clone(),
            encapsulation_public_key: enc_pk,
            provenance: IdentityPinProvenance::Observed.into(),
            first_seen_at: Some("2026-07-01T00:00:00.000Z".to_owned()),
        },
    )?;
    assert_eq!(bound.signing_key_fingerprint, sig_fp);
    assert_eq!(bound.provenance, IdentityPinProvenance::Observed as i32);
    assert!(h.state.slice_revision(SliceId::Runtime).0 > runtime_rev);

    let lookup: GetBoundUserIdResponse = h.call(
        &org_rpc("GetBoundUserId"),
        &GetBoundUserIdRequest {
            identity_trust_domain: "api.example".to_owned(),
            signing_key_fingerprint: sig_fp,
        },
    )?;
    assert_eq!(lookup.user_id.as_deref(), Some("user-1"));

    let eq_msg = h.expect_err_message(
        &org_rpc("SetIdentityAccountBinding"),
        &SetIdentityAccountBindingRequest {
            identity_trust_domain: "api.example".to_owned(),
            user_id: "user-1".to_owned(),
            signing_public_key: sig_pk,
            encapsulation_public_key: other_enc_pk,
            provenance: IdentityPinProvenance::Self_.into(),
            first_seen_at: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(eq_msg.contains("[equivocation_detected]"));
    Ok(())
}

#[test]
fn org_service_orgs_pauses_intents_incidents_and_usage() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-org", "org-1")?;

    let orgs: ListLocalOrganizationsResponse = h.call(
        &org_rpc("ListLocalOrganizations"),
        &ListLocalOrganizationsRequest {
            requester_user_id: Some("user-1".to_owned()),
        },
    )?;
    assert_eq!(orgs.organizations.len(), 1);
    assert_eq!(orgs.organizations[0].organization_id, "org-1");
    assert_eq!(orgs.organizations[0].container_count, 1);

    let pause_rev = h.state.slice_revision(SliceId::OrgManager).0;
    let paused_resp: SetOrgSyncPauseResponse = h.call(
        &org_rpc("SetOrgSyncPause"),
        &SetOrgSyncPauseRequest {
            organization_id: "org-1".to_owned(),
            paused: true,
            resume_nonce: None,
        },
    )?;
    assert!(paused_resp.paused);
    assert_eq!(paused_resp.paused_count, 1);
    assert!(h.state.slice_revision(SliceId::OrgManager).0 > pause_rev);

    let resumed: SetOrgSyncPauseResponse = h.call(
        &org_rpc("SetOrgSyncPause"),
        &SetOrgSyncPauseRequest {
            organization_id: "org-1".to_owned(),
            paused: false,
            resume_nonce: Some("resume-custom-1".to_owned()),
        },
    )?;
    assert!(!resumed.paused);
    assert_eq!(resumed.paused_count, 0);

    let pause_list: ListOrgSyncPausesResponse =
        h.call(&org_rpc("ListOrgSyncPauses"), &ListOrgSyncPausesRequest {})?;
    assert_eq!(pause_list.paused_organization_ids.len(), 0);
    assert_eq!(
        pause_list.resume_resets.get("org-1").map(String::as_str),
        Some("resume-custom-1")
    );

    let rm: GetOrgReadModelResponse = h.call(
        &org_rpc("GetOrgReadModel"),
        &GetOrgReadModelRequest {
            organization_id: "org-1".to_owned(),
            requester_user_id: Some("user-1".to_owned()),
        },
    )?;
    assert_eq!(
        rm.read_model.as_ref().map(|r| r.organization_id.as_str()),
        Some("org-1")
    );

    h.expect_err(
        &org_rpc("ListLocalIntents"),
        &ListLocalIntentsRequest {
            lane: Some("container".to_owned()),
            status: None,
            limit: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    let intents: ListLocalIntentsResponse = h.call(
        &org_rpc("ListLocalIntents"),
        &ListLocalIntentsRequest {
            lane: None,
            status: None,
            limit: Some(50),
        },
    )?;
    assert_eq!(intents.intents.len(), 0);

    let notices: ListLocalSyncNoticesResponse = h.call(
        &org_rpc("ListLocalSyncNotices"),
        &ListLocalSyncNoticesRequest {},
    )?;
    assert_eq!(notices.notices.len(), 0);
    Ok(())
}

#[test]
fn org_service_incidents_enrollment_and_usage() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let _ = boot_root(&mut h, "root-inc", "org-1")?;

    let mut hashes = HashMap::new();
    hashes.insert("head".to_owned(), "sha256:abc".to_owned());
    let inc_rev = h.state.slice_revision(SliceId::SystemMonitor).0;
    let rec: RecordSecurityIncidentResponse = h.call(
        &org_rpc("RecordSecurityIncident"),
        &RecordSecurityIncidentRequest {
            code: "hash_mismatch".to_owned(),
            operation: "verify".to_owned(),
            object_kind: "document".to_owned(),
            object_id: Some("doc-1".to_owned()),
            organization_id: Some("org-1".to_owned()),
            trust_domain: Some("api.example".to_owned()),
            evidence_hashes: hashes,
            detected_at: None,
            last_detected_at: None,
            occurrence_count: Some(2),
        },
    )?;
    assert!(rec.incident.is_some());
    assert!(h.state.slice_revision(SliceId::SystemMonitor).0 > inc_rev);

    let listed_inc: ListSecurityIncidentsResponse = h.call(
        &org_rpc("ListSecurityIncidents"),
        &ListSecurityIncidentsRequest { limit: Some(10) },
    )?;
    assert_eq!(listed_inc.incidents.len(), 1);
    assert_eq!(listed_inc.incidents[0].occurrence_count, 2);

    h.expect_err(
        &org_rpc("RecordSecurityIncident"),
        &RecordSecurityIncidentRequest {
            code: "hash_mismatch".to_owned(),
            operation: "verify".to_owned(),
            object_kind: "document".to_owned(),
            object_id: None,
            organization_id: None,
            trust_domain: None,
            evidence_hashes: HashMap::new(),
            detected_at: None,
            last_detected_at: None,
            occurrence_count: Some(-1),
        },
        ErrorCode::InvalidArgument,
    )?;

    let enrollment: GetDeviceEnrollmentResponse = h.call(
        &org_rpc("GetDeviceEnrollment"),
        &GetDeviceEnrollmentRequest {
            identity_trust_domain: "api.example".to_owned(),
            user_id: "user-1".to_owned(),
        },
    )?;
    assert!(enrollment.enrollment.is_none());

    let usage: MeasureOrgDeviceDataUsageResponse = h.call(
        &org_rpc("MeasureOrgDeviceDataUsage"),
        &MeasureOrgDeviceDataUsageRequest {
            organization_id: "org-1".to_owned(),
        },
    )?;
    assert_eq!(usage.organization_id, "org-1");
    assert!(usage.documents.is_some());
    assert!(usage.blobs.is_some());
    Ok(())
}

#[test]
fn org_service_policy_journal_status_abandon_and_discard() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let pub_key = vec![0x44_u8; 32];
    let scope = PolicyJournalScope {
        identity_trust_domain: "api.example".to_owned(),
        organization_id: "org-pj".to_owned(),
        user_id: "u-1".to_owned(),
        signing_fingerprint: hex_lower(&sha256_bytes(&pub_key)),
        device_signer: None,
    };

    let status: GetPolicyJournalStatusResponse = h.call(
        &org_rpc("GetPolicyJournalStatus"),
        &GetPolicyJournalStatusRequest {
            scope: Some(scope.clone()),
            signing_public_key: pub_key.clone(),
        },
    )?;
    assert!(matches!(
        status.outcome,
        Some(get_policy_journal_status_response::Outcome::Empty(_))
    ));

    let mut expected = AuthoredPrincipalMutation::default();
    expected.kind = AuthoredPrincipalMutationKind::GroupCreate.into();
    expected.group_id = "g-1".to_owned();
    expected.request_json = "{}".to_owned();

    let err_msg = h.expect_err_message(
        &org_rpc("AbandonPolicyJournal"),
        &AbandonPolicyJournalRequest {
            scope: Some(scope.clone()),
            signing_public_key: pub_key.clone(),
            expected_mutation: Some(expected.clone()),
            acknowledge_unknown_outcome: false,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(err_msg.contains("[policy_journal_error]"));

    let abandoned: AbandonPolicyJournalResponse = h.call(
        &org_rpc("AbandonPolicyJournal"),
        &AbandonPolicyJournalRequest {
            scope: Some(scope.clone()),
            signing_public_key: pub_key.clone(),
            expected_mutation: Some(expected),
            acknowledge_unknown_outcome: true,
        },
    )?;
    assert!(!abandoned.abandoned);

    let discarded: DiscardUnreadablePolicyJournalResponse = h.call(
        &org_rpc("DiscardUnreadablePolicyJournal"),
        &DiscardUnreadablePolicyJournalRequest {
            scope: Some(scope),
            signing_public_key: pub_key,
            expected_record_id: "rec-1".to_owned(),
            acknowledge_unknown_outcome: true,
        },
    )?;
    assert!(!discarded.discarded);
    Ok(())
}
