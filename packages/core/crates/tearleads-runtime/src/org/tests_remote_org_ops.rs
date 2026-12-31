#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1 as pb;

use crate::auth::tests_remote_auth_ops::setup_sync;
use crate::session_state::WasmEngineState;
use crate::sync::tests_http_slot_races::{identity_answer, import_user};
use crate::test_host::{
    NativeCallbackHost, call_proto_ok, deliver_http_json_proto, find_proto_http,
    last_remote_workflow_result, org_import_user_req, org_op_proto, org_op_req,
    parse_workflow_data_json, remote_org_proto,
};

fn bound_user_id(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    signing_fp: &str,
) -> Option<String> {
    call_proto_ok::<_, pb::GetBoundUserIdResponse>(
        host,
        state,
        "tearleads.engine.v1.EngineOrgService/GetBoundUserId",
        &pb::GetBoundUserIdRequest {
            identity_trust_domain: "https://api.example".to_owned(),
            signing_key_fingerprint: signing_fp.to_owned(),
        },
    )
    .user_id
}

#[test]
fn remote_org_memberships_profile_and_roster_two_factor() {
    let (host, mut state) = setup_sync(true);

    // 1) listUserOrganizations
    let list_start = org_op_proto(
        &host,
        &mut state,
        pb::RemoteOrgWorkflowOperation::ListUserOrganizations,
    );
    let (lreq, lm, lu, _) = find_proto_http(&list_start).unwrap();
    assert_eq!(lm, "GET");
    assert!(lu.ends_with("/organization-memberships"));
    let listed = deliver_http_json_proto(
        &host,
        &mut state,
        lreq,
        200,
        &json!({
            "memberships": [{
                "organizationId": "org-1",
                "isPersonalOrganizationOwner": true,
                "syncPaused": false,
                "leaveRequestedAt": null
            }],
            "revision": "rev-1"
        }),
    );
    let list_wf = last_remote_workflow_result(&listed);
    assert!(list_wf.ok);
    assert_eq!(
        parse_workflow_data_json(list_wf)["memberships"][0]["organizationId"],
        "org-1"
    );

    // 2) updateOrgProfile
    let mut prof_req = org_op_req(pb::RemoteOrgWorkflowOperation::UpdateOrgProfile);
    prof_req.organization_id = Some("org-1".to_owned());
    prof_req.profile_document_id = Some("doc-prof-1".to_owned());
    let prof_start = remote_org_proto(&host, &mut state, &prof_req);
    let (preq, pm, _, pbody) = find_proto_http(&prof_start).unwrap();
    assert_eq!(pm, "PUT");
    assert_eq!(pbody["profileDocumentId"], "doc-prof-1");
    let prof_done = deliver_http_json_proto(
        &host,
        &mut state,
        preq,
        200,
        &json!({ "organizationId": "org-1", "profileDocumentId": "doc-prof-1" }),
    );
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&prof_done))["profileDocumentId"],
        "doc-prof-1"
    );

    // 3) setRosterTwoFactorRequired
    let mut tf_req = org_op_req(pb::RemoteOrgWorkflowOperation::SetRosterTwoFactorRequired);
    tf_req.organization_id = Some("org-1".to_owned());
    tf_req.user_id = Some("u-2".to_owned());
    tf_req.required = Some(true);
    let tf_start = remote_org_proto(&host, &mut state, &tf_req);
    let (treq, tm, _, tbody) = find_proto_http(&tf_start).unwrap();
    assert_eq!(tm, "PUT");
    assert_eq!(tbody["required"], true);
    let mut roster_body = json!({
        "userId": "u-2",
        "status": "active",
        "isPersonalOrganizationOwner": false,
        "isSelf": false,
        "twoFactorRequired": true,
        "signingKeyFingerprint": "a".repeat(64),
        "encapsulationKeyFingerprint": "b".repeat(64),
    });
    for k in ["createdAt", "joinedAt", "updatedAt"] {
        roster_body[k] = json!("2026-04-01T00:00:00.000Z");
    }
    let tf_done = deliver_http_json_proto(&host, &mut state, treq, 200, &roster_body);
    assert_eq!(
        parse_workflow_data_json(last_remote_workflow_result(&tf_done))["rosterUser"]["twoFactorRequired"],
        true
    );
}

#[test]
fn remote_org_import_verified_user_rolls_back_on_fingerprint_mismatch() {
    let (host, mut state) = setup_sync(true);

    // Security check: mismatched expectedSigningKeyFingerprint MUST fail AND roll back pin!
    let (bob_pk, bob_secret) = ml_dsa87_keygen(&[0x51_u8; 32]).unwrap();
    let (bob_kem, _) = ml_kem1024_keygen(&[0x52_u8; 64]).unwrap();
    let bob_fp = hex_lower(&sha256_bytes(&bob_pk));
    let bob_kem_fp = hex_lower(&sha256_bytes(&bob_kem));
    let bob_pop = crate::sync::tests_http_slot_races::test_root_identity_pop(
        "https://api.example",
        "u-bob",
        &bob_pk,
        &bob_secret,
        &bob_kem,
    );
    let user_id_resp = json!({
        "userId": "u-bob",
        "signingPublicKey": encode_canonical_base64(&bob_pk),
        "signingKeyFingerprint": bob_fp,
        "encapsulationPublicKey": encode_canonical_base64(&bob_kem),
        "encapsulationKeyFingerprint": bob_kem_fp,
        "rootIdentityPop": bob_pop,
    });

    let mut bad_req = org_import_user_req(None, "u-bob", pb::IdentityPinProvenance::Link, false);
    bad_req.expected_signing_key_fingerprint = Some("f".repeat(64));
    let bad_imp = remote_org_proto(&host, &mut state, &bad_req);
    let (breq, ..) = find_proto_http(&bad_imp).unwrap();
    let bad_done = deliver_http_json_proto(&host, &mut state, breq, 200, &user_id_resp);
    assert!(!last_remote_workflow_result(&bad_done).ok);
    // Verify savepoint rolled back: bob's key MUST NOT be pinned in SQLite!
    assert_eq!(bound_user_id(&host, &mut state, &bob_fp), None);

    // Now import with matching fingerprint -> succeeds and persists pin!
    let mut good_req = org_import_user_req(None, "u-bob", pb::IdentityPinProvenance::Link, false);
    good_req.expected_signing_key_fingerprint = Some(bob_fp.clone());
    good_req.expected_encapsulation_key_fingerprint = Some(bob_kem_fp);
    let good_imp = remote_org_proto(&host, &mut state, &good_req);
    let (greq, ..) = find_proto_http(&good_imp).unwrap();
    let good_done = deliver_http_json_proto(&host, &mut state, greq, 200, &user_id_resp);
    let good_wf = last_remote_workflow_result(&good_done);
    assert!(good_wf.ok);
    // A link to Bob names this fingerprint, and so does the pin on its own.
    let fingerprint =
        user_identity_bundle_fingerprint("https://api.example", "u-bob", &bob_pk, &bob_kem);
    assert_eq!(
        parse_workflow_data_json(good_wf)["bundleFingerprint"],
        fingerprint.as_str()
    );
    let mut pin_req = org_import_user_req(None, "u-bob", pb::IdentityPinProvenance::Link, false);
    pin_req.pin_only = true;
    let pinned = remote_org_proto(&host, &mut state, &pin_req);
    let pinned_data = parse_workflow_data_json(last_remote_workflow_result(&pinned));
    assert_eq!(pinned_data["found"], true);
    assert_eq!(pinned_data["bundleFingerprint"], fingerprint.as_str());
    assert_eq!(
        bound_user_id(&host, &mut state, &bob_fp).as_deref(),
        Some("u-bob")
    );
}

/// Nothing but the engine compares a link with the keys that the server sends.
#[test]
fn an_identity_link_to_other_keys_is_refused() {
    let (bob, _) = identity_answer("u-bob", 0x51);
    let key = |field: &str| decode_canonical_base64(bob[field].as_str().unwrap()).unwrap();
    let link = user_identity_bundle_fingerprint(
        "https://api.example",
        "u-bob",
        &key("signingPublicKey"),
        &key("encapsulationPublicKey"),
    );
    let mut is_confirmed = import_user("u-bob");
    is_confirmed.pin_only = true;
    let with_bundle = |fp: String| {
        let mut req = import_user("u-bob");
        req.expected_bundle_fingerprint = Some(fp);
        req
    };
    for is_known in [false, true] {
        let (host, mut state) = setup_sync(true);
        if is_known {
            // Only observed: no link has confirmed him yet.
            crate::test_host::set_identity_account_binding_proto(
                &host,
                &mut state,
                "https://api.example",
                "u-bob",
                (&key("signingPublicKey"), &key("encapsulationPublicKey")),
                pb::IdentityPinProvenance::Observed,
            );
        }
        let mut run = |req: &pb::RemoteOrgWorkflowRequest| -> (bool, Option<String>, Value) {
            let mut answer = remote_org_proto(&host, &mut state, req);
            if answer.last_workflow_result.is_none() {
                let (request, ..) = find_proto_http(&answer).unwrap();
                answer = deliver_http_json_proto(&host, &mut state, request, 200, &bob);
            }
            let wf = last_remote_workflow_result(&answer);
            let data = wf
                .data_json
                .as_deref()
                .map_or(Value::Null, |s| serde_json::from_str(s).unwrap());
            (wf.ok, wf.error.clone(), data)
        };

        let (ok, err, _) = run(&with_bundle("f".repeat(64)));
        assert!(!ok, "{err:?}");
        assert!(
            err.as_deref()
                .unwrap()
                .contains("does not match expected fingerprint")
        );
        assert_eq!(run(&is_confirmed).2["found"], false);

        let (ok_c, _, confirmed_data) = run(&with_bundle(link.clone()));
        assert!(ok_c);
        let (_, _, known_data) = run(&is_confirmed);
        assert_eq!(known_data["found"], true);
        for data in [confirmed_data, known_data] {
            assert_eq!(data["bundleFingerprint"], link);
        }
    }
}
