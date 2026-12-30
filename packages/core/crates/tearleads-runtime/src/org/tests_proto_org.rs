//! End-to-end Rust tests for stateful `EngineOrgService` Protobuf RPCs.

use std::collections::HashMap;

use serde_json::json;
use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::policy_journal::{
    AuthoredPrincipalMutation as EngineAuthoredMutation, JournalSigningKeypair,
    PrincipalMutationJournalScope, submit_journaled_principal_mutation,
};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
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

use crate::containers::tests_proto_containers::{TestRes, boot_root};
use crate::host_bridge::{FixedClock, HostRng, HostStoragePort};
use crate::test_host::save_note_proto;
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

    let get_req = GetBoundUserIdRequest {
        identity_trust_domain: "api.example".to_owned(),
        signing_key_fingerprint: sig_fp.clone(),
    };
    let missing: GetBoundUserIdResponse = h.call(&org_rpc("GetBoundUserId"), &get_req)?;
    assert!(missing.user_id.is_none());

    let runtime_rev = h.state.slice_revision(SliceId::Runtime).0;
    let folders_rev = h.state.slice_revision(SliceId::Explorer).0;
    let set_rpc = org_rpc("SetIdentityAccountBinding");
    let bind_req = |enc: &[u8], prov: IdentityPinProvenance, ts: Option<&str>| {
        SetIdentityAccountBindingRequest {
            identity_trust_domain: "api.example".to_owned(),
            user_id: "user-1".to_owned(),
            signing_public_key: sig_pk.clone(),
            encapsulation_public_key: enc.to_vec(),
            provenance: prov.into(),
            first_seen_at: ts.map(str::to_owned),
        }
    };
    let bound: SetIdentityAccountBindingResponse = h.call(
        &set_rpc,
        &bind_req(
            &enc_pk,
            IdentityPinProvenance::Observed,
            Some("2026-07-01T00:00:00.000Z"),
        ),
    )?;
    assert_eq!(bound.signing_key_fingerprint, sig_fp);
    assert_eq!(bound.provenance, IdentityPinProvenance::Observed as i32);
    assert!(h.state.slice_revision(SliceId::Runtime).0 > runtime_rev);
    // A page that waits for its root asks again.
    assert!(h.state.slice_revision(SliceId::Explorer).0 > folders_rev);
    let lookup: GetBoundUserIdResponse = h.call(&org_rpc("GetBoundUserId"), &get_req)?;
    assert_eq!(lookup.user_id.as_deref(), Some("user-1"));

    // Conflicting observed keys fail; verified self supersedes observed, then locks.
    let obs_eq = h.expect_err_message(
        &set_rpc,
        &bind_req(&other_enc_pk, IdentityPinProvenance::Observed, None),
        ErrorCode::InvalidArgument,
    )?;
    assert!(obs_eq.contains("[equivocation_detected]"));
    let verified: SetIdentityAccountBindingResponse = h.call(
        &set_rpc,
        &bind_req(&other_enc_pk, IdentityPinProvenance::Self_, None),
    )?;
    assert_eq!(verified.provenance, IdentityPinProvenance::Self_ as i32);
    let eq_msg = h.expect_err_message(
        &set_rpc,
        &bind_req(&enc_pk, IdentityPinProvenance::Self_, None),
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
        &ListLocalOrganizationsRequest {},
    )?;
    assert_eq!(orgs.organizations.len(), 1);
    assert_eq!(orgs.organizations[0].organization_id, "org-1");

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
    assert_eq!(
        listed_inc.incidents[0]
            .evidence_hashes
            .get("head")
            .map(String::as_str),
        Some("sha256:abc")
    );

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

    save_note_proto(
        &h.host,
        &mut h.state,
        "doc-usage-1",
        "root-inc",
        "seed-usage-1",
        "hello usage",
    );
    let usage: MeasureOrgDeviceDataUsageResponse = h.call(
        &org_rpc("MeasureOrgDeviceDataUsage"),
        &MeasureOrgDeviceDataUsageRequest {
            organization_id: "org-1".to_owned(),
        },
    )?;
    assert_eq!(usage.organization_id, "org-1");
    assert!(
        usage
            .documents
            .as_ref()
            .is_some_and(|d| d.document_count >= 1)
    );
    assert!(usage.total_byte_length > 0);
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

    let discard_err = h.expect_err_message(
        &org_rpc("DiscardUnreadablePolicyJournal"),
        &DiscardUnreadablePolicyJournalRequest {
            scope: Some(scope.clone()),
            signing_public_key: pub_key.clone(),
            expected_record_id: "rec-1".to_owned(),
            acknowledge_unknown_outcome: false,
        },
        ErrorCode::InvalidArgument,
    )?;
    assert!(discard_err.contains("[policy_journal_error]"));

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

struct FailingJournalHttp;

impl HttpPort for FailingJournalHttp {
    fn send(&mut self, _request: &HttpRequest) -> Result<HttpResponse, PortError> {
        Err(PortError::Io("simulated outage".to_owned()))
    }
}

fn seed_pending_journal_row(
    h: &ProtoHarness,
    scope: &PrincipalMutationJournalScope,
    pub_key: &[u8],
    sec_key: &[u8],
    group_id: &str,
) -> TestRes<()> {
    let mut storage = HostStoragePort::new(&h.host);
    let mut http = FailingJournalHttp;
    let clock = FixedClock(1_775_044_800_000);
    let mut sync_client = SyncHttpClient::new("https://api.example", &mut http, &clock)?;
    sync_client.set_session(SessionContext {
        user_id: scope.user_id.clone(),
        token: "tok-1".to_owned(),
        issued_at_ms: 1_775_044_800_000,
        login_ws_ticket: None,
    })?;
    let mut admin = AdminHttpClient::from_sync_client(sync_client);
    let mut rng = HostRng::new(&h.host);
    let mutation = EngineAuthoredMutation::GroupDelete {
        group_id: group_id.to_owned(),
        request: json!({
            "organizationPolicy": {
                "state": {
                    "principalType": "organization",
                    "principalId": scope.organization_id,
                    "signerUserId": scope.user_id,
                    "signerDeviceId": "root",
                    "signerUserKeyFingerprint": scope.signing_fingerprint,
                }
            }
        }),
    };
    let _ = submit_journaled_principal_mutation(
        &mut storage,
        &mut admin,
        &mut rng,
        scope,
        &mutation,
        JournalSigningKeypair {
            public_key: pub_key,
            secret_key: sec_key,
        },
        None,
    )?;
    Ok(())
}

#[test]
fn org_service_policy_journal_pending_abandon_and_unreadable_discard() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let (pub_key, sec_key) = ml_dsa87_keygen(&[0x61; 32])?;
    let fp = hex_lower(&sha256_bytes(&pub_key));
    let eng_scope = PrincipalMutationJournalScope {
        identity_trust_domain: "api.example".to_owned(),
        organization_id: "org-pj-live".to_owned(),
        user_id: "alice".to_owned(),
        signing_fingerprint: fp.clone(),
        device_signer: None,
    };
    let proto_scope = PolicyJournalScope {
        identity_trust_domain: "api.example".to_owned(),
        organization_id: "org-pj-live".to_owned(),
        user_id: "alice".to_owned(),
        signing_fingerprint: fp,
        device_signer: None,
    };
    let grp_pending = "11111111-1111-4111-8111-111111111111";
    let grp_corrupt = "22222222-2222-4222-8222-222222222222";
    seed_pending_journal_row(&h, &eng_scope, &pub_key, &sec_key, grp_pending)?;

    let status: GetPolicyJournalStatusResponse = h.call(
        &org_rpc("GetPolicyJournalStatus"),
        &GetPolicyJournalStatusRequest {
            scope: Some(proto_scope.clone()),
            signing_public_key: pub_key.clone(),
        },
    )?;
    let Some(get_policy_journal_status_response::Outcome::Pending(pending)) = status.outcome else {
        return Err("expected Pending policy journal outcome".into());
    };
    let returned_mutation = pending.mutation.ok_or("missing pending mutation")?;
    assert_eq!(returned_mutation.group_id, grp_pending);
    assert_eq!(
        returned_mutation.kind,
        AuthoredPrincipalMutationKind::GroupDelete as i32
    );

    let rev_before = h.state.slice_revision(SliceId::OrgManager).0;
    let abandoned: AbandonPolicyJournalResponse = h.call(
        &org_rpc("AbandonPolicyJournal"),
        &AbandonPolicyJournalRequest {
            scope: Some(proto_scope.clone()),
            signing_public_key: pub_key.clone(),
            expected_mutation: Some(returned_mutation),
            acknowledge_unknown_outcome: true,
        },
    )?;
    assert!(abandoned.abandoned);
    assert!(h.state.slice_revision(SliceId::OrgManager).0 > rev_before);

    seed_pending_journal_row(&h, &eng_scope, &pub_key, &sec_key, grp_corrupt)?;
    tearleads_client::ports::StoragePort::exec(
        &mut HostStoragePort::new(&h.host),
        &tearleads_client::ports::SqlQuery {
            sql: "UPDATE principal_mutation_journal SET serialized_request = ? WHERE organization_id = ?"
                .to_owned(),
            bindings: vec![
                tearleads_client::ports::SqlValue::Text("{corrupted".to_owned()),
                tearleads_client::ports::SqlValue::Text(eng_scope.organization_id.clone()),
            ],
        },
    )?;
    let unreadable: GetPolicyJournalStatusResponse = h.call(
        &org_rpc("GetPolicyJournalStatus"),
        &GetPolicyJournalStatusRequest {
            scope: Some(proto_scope.clone()),
            signing_public_key: pub_key.clone(),
        },
    )?;
    let Some(get_policy_journal_status_response::Outcome::Unreadable(unr)) = unreadable.outcome
    else {
        return Err("expected Unreadable policy journal outcome".into());
    };
    assert_ne!(unr.record_id, "");

    let rev_before_discard = h.state.slice_revision(SliceId::OrgManager).0;
    let discarded: DiscardUnreadablePolicyJournalResponse = h.call(
        &org_rpc("DiscardUnreadablePolicyJournal"),
        &DiscardUnreadablePolicyJournalRequest {
            scope: Some(proto_scope),
            signing_public_key: pub_key,
            expected_record_id: unr.record_id,
            acknowledge_unknown_outcome: true,
        },
    )?;
    assert!(discarded.discarded);
    assert!(h.state.slice_revision(SliceId::OrgManager).0 > rev_before_discard);
    Ok(())
}

#[test]
fn org_service_rejects_unspecified_identity_pin_provenance() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    let (sign_pub, _) = ml_dsa87_keygen(&[0x63; 32])?;
    let (enc_pub, _) = tearleads_core::pqc::ml_kem1024_keygen(&[0x64; 64])?;
    h.expect_err(
        &org_rpc("SetIdentityAccountBinding"),
        &SetIdentityAccountBindingRequest {
            identity_trust_domain: "api.example".to_owned(),
            user_id: "alice".to_owned(),
            signing_public_key: sign_pub,
            encapsulation_public_key: enc_pub,
            provenance: IdentityPinProvenance::Unspecified as i32,
            first_seen_at: None,
        },
        ErrorCode::InvalidArgument,
    )?;
    Ok(())
}
