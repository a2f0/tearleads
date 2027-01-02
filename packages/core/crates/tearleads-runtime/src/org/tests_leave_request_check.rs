#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::leave_request_checks::{LeaveRequestCheck, save_leave_request_check};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::auth::tests_remote_auth_ops::{deliver_json, first_http, setup_sync, sync_step_json};
use crate::host_bridge::HostStoragePort;
use crate::org::tests_remote_org_mutations::{API, BOB_ID, NOW_ISO, ORG_ID};

fn exec_sql(host: &crate::test_host::NativeCallbackHost, sql: &str, bindings: &[&str]) {
    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: bindings
                .iter()
                .map(|v| SqlValue::Text((*v).to_owned()))
                .collect(),
        })
        .unwrap();
}

fn sample_leave_request(requested_at: &str) -> Value {
    json!({
        "organizationId": ORG_ID,
        "userId": BOB_ID,
        "requestedAt": requested_at,
        "membersHead": {
            "principalId": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            "version": 1,
            "keyEpoch": 1,
            "stateHash": "c".repeat(64),
            "keyFingerprint": "d".repeat(64),
        },
        "signerDeviceId": "root",
        "signerKeyFingerprint": "a".repeat(64),
        "signature": encode_canonical_base64(&[7u8; 32]),
    })
}

/// The first policy of an organization, with a well-formed hash and without the
/// signed fields.
pub(super) fn unsigned_policy_of(organization_id: &str) -> Value {
    json!({
        "currentState": {
            "principalType": "organization",
            "principalId": organization_id,
            "version": 1,
            "stateHash": "a".repeat(64),
        },
        "currentProjection": [],
        "currentGrants": [],
        "previousStates": [],
        "historyPage": { "afterVersion": 0, "nextAfterVersion": null },
    })
}

fn roster_response(leave_request: &Value) -> Value {
    json!({
        "userId": BOB_ID,
        "status": "active",
        "isPersonalOrganizationOwner": false,
        "isSelf": false,
        "twoFactorRequired": true,
        "signingKeyFingerprint": "a".repeat(64),
        "encapsulationKeyFingerprint": "b".repeat(64),
        "profileDocumentId": "doc-prof-bob",
        "leaveRequest": leave_request,
        "createdAt": NOW_ISO,
        "joinedAt": NOW_ISO,
        "updatedAt": NOW_ISO,
    })
}

fn run_roster_mutation(
    host: &crate::test_host::NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    req: &tearleads_proto::engine::v1::RemoteOrgWorkflowRequest,
    served_leave_request: &Value,
) -> Value {
    let started = crate::test_host::remote_org_proto(host, state, req);
    let (request_id, ..) = crate::test_host::find_proto_http(&started).unwrap();
    let done = crate::test_host::deliver_http_json_proto(
        host,
        state,
        request_id,
        200,
        &roster_response(served_leave_request),
    );
    crate::test_host::parse_workflow_data_json(crate::test_host::last_remote_workflow_result(&done))
        ["rosterUser"]["leaveRequest"]
        .clone()
}

fn seed_directory_with_leave_request(
    host: &crate::test_host::NativeCallbackHost,
    members_hash: &str,
    request_json: &str,
) {
    let fp = "a".repeat(64);
    exec_sql(
        host,
        r#"INSERT OR REPLACE INTO "organization_read_model_state"
             (organization_id, cursor, profile_document_id, member_group_id,
              member_group_state_hash, organization_state_hash, organization_state_version,
              organization_key_epoch, organization_key_fingerprint,
              organization_member_count, updated_at)
           VALUES (?1, 'c1', NULL, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', ?2, ?3, 1, 1, ?3, 2, ?4)"#,
        &[ORG_ID, members_hash, &fp, NOW_ISO],
    );
    exec_sql(
        host,
        r#"INSERT OR REPLACE INTO "organization_read_model_directory_users"
             (organization_id, user_id, sort_order, signing_key_fingerprint,
              encapsulation_key_fingerprint, is_personal_organization_owner, created_at,
              status, joined_at, updated_at, leave_request, two_factor_required)
           VALUES (?1, ?2, 0, ?3, ?3, 0, ?4, 'active', ?4, ?4, ?5, 0)"#,
        &[ORG_ID, BOB_ID, &fp, NOW_ISO, request_json],
    );
}

#[test]
fn remote_org_roster_mutations_hide_unverified_leave_requests() {
    let (host, mut state) = setup_sync(true);
    let forged = sample_leave_request("2026-04-01T12:00:00.000Z");
    let mut update_profile = crate::test_host::org_op_req(
        tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::UpdateRosterEntry,
    );
    update_profile.organization_id = Some(ORG_ID.to_owned());
    update_profile.user_id = Some(BOB_ID.to_owned());
    update_profile.profile_document_id = Some("doc-prof-bob".to_owned());
    let mut update_two_factor = crate::test_host::org_op_req(
        tearleads_proto::engine::v1::RemoteOrgWorkflowOperation::SetRosterTwoFactorRequired,
    );
    update_two_factor.organization_id = Some(ORG_ID.to_owned());
    update_two_factor.user_id = Some(BOB_ID.to_owned());
    update_two_factor.required = Some(true);

    // Unverified leaveRequest on both roster mutations is stripped to null.
    assert_eq!(
        run_roster_mutation(&host, &mut state, &update_profile, &forged),
        Value::Null
    );
    assert_eq!(
        run_roster_mutation(&host, &mut state, &update_two_factor, &forged),
        Value::Null
    );

    // Once locally verified as genuine, the matching leaveRequest is preserved,
    // even when the stored directory JSON preserves extra wire fields.
    let members_hash = "c".repeat(64);
    let mut stored_with_extra = forged.clone();
    stored_with_extra["extraWireField"] = json!("kept-by-directory-lane");
    let verified_json = stored_with_extra.to_string();
    seed_directory_with_leave_request(&host, &members_hash, &verified_json);
    let fp = "a".repeat(64);
    seed_leave_check(&host, &members_hash, &verified_json, &fp);
    assert_eq!(
        run_roster_mutation(&host, &mut state, &update_profile, &forged)["requestedAt"],
        "2026-04-01T12:00:00.000Z"
    );

    // A different forged leaveRequest still does not match the verified one.
    let other_forged = sample_leave_request("2026-04-02T12:00:00.000Z");
    assert_eq!(
        run_roster_mutation(&host, &mut state, &update_profile, &other_forged),
        Value::Null
    );
}

fn has_slice_invalidation(result: &Value, slice: &str) -> bool {
    result["effects"].as_array().is_some_and(|effects| {
        effects.iter().any(|eff| {
            eff["type"] == "invalidateSlices"
                && eff["sliceKeys"]
                    .as_array()
                    .is_some_and(|keys| keys.iter().any(|k| k.as_str() == Some(slice)))
        })
    })
}

fn seed_leave_check(
    host: &crate::test_host::NativeCallbackHost,
    members_hash: &str,
    request: &str,
    fp: &str,
) {
    let mut storage = HostStoragePort::new(host);
    save_leave_request_check(
        &mut storage,
        &LeaveRequestCheck {
            organization_id: ORG_ID,
            user_id: BOB_ID,
            request,
            members_state_hash: members_hash,
            identity_trust_domain: API,
            root_signing_key_fingerprint: Some(fp),
            root_recovery_key_fingerprint: Some(fp),
            device_chain_version: Some(1),
            genuine: true,
        },
    )
    .unwrap();
}

#[test]
fn trust_epoch_advance_requeues_leave_request_checks_and_invalidates_org_manager() {
    let (host, mut state) = setup_sync(true);
    let members_hash = "c".repeat(64);
    let req_json = sample_leave_request("2026-04-01T12:00:00.000Z").to_string();
    seed_directory_with_leave_request(&host, &members_hash, &req_json);
    let fp = "a".repeat(64);
    seed_leave_check(&host, &members_hash, &req_json, &fp);
    // Initial step records the starting trust epoch with nothing unchecked.
    let step1 = sync_step_json(&host, &mut state);
    assert!(!has_slice_invalidation(&step1, "org-manager"));

    // Another verified read advances BOB's device chain checkpoint and bumps trust_epoch.
    exec_sql(
        &host,
        r#"INSERT INTO "user_device_chain_checkpoints"
             (identity_trust_domain, user_id, root_signing_key_fingerprint,
              root_recovery_key_fingerprint, version, state_hash, updated_at)
           VALUES (?1, ?2, ?3, ?3, 2, ?3, ?4)"#,
        &[API, BOB_ID, &fp, NOW_ISO],
    );
    state.sync.as_mut().unwrap().note_trust_commit();

    let step2 = sync_step_json(&host, &mut state);
    assert!(
        has_slice_invalidation(&step2, "org-manager"),
        "expected org-manager invalidation after device chain checkpoint advance, got {step2}"
    );
    let (req_id, method, url, _) = first_http(&step2);
    assert_eq!(method, "GET");
    assert!(
        url.contains("/principals/"),
        "expected background leave-request policy fetch, got {url}"
    );

    // Delivering a malformed policy state triggers a keying refusal that records
    // a security incident and invalidates system-monitor.
    let policy = unsigned_policy_of(ORG_ID);
    let done = deliver_json(&host, &mut state, req_id, 200, &policy);
    assert!(
        has_slice_invalidation(&done, "system-monitor"),
        "expected system-monitor invalidation on keying refusal, got {done}"
    );
    let mut storage = HostStoragePort::new(&host);
    let incidents = list_security_incidents(&mut storage, 10).unwrap();
    assert!(
        incidents
            .iter()
            .any(|inc| inc.operation == "organization.leave_request.verify"),
        "expected leave_request.verify security incident, got {incidents:?}"
    );
}
