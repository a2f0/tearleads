#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_engine::sync::hex_lower;

use crate::auth::tests_remote_auth_ops::{call_ok, deliver_json, first_http, setup_sync};
use crate::session_state::WasmEngineState;
use crate::sync::tests_http_slot_races::{identity_answer, import_user};
use crate::test_host::{NativeCallbackHost, call_proto_ok};

fn bound_user_id(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    signing_fp: &str,
) -> Option<String> {
    call_proto_ok::<_, tearleads_proto::engine::v1::GetBoundUserIdResponse>(
        host,
        state,
        "tearleads.engine.v1.EngineOrgService/GetBoundUserId",
        &tearleads_proto::engine::v1::GetBoundUserIdRequest {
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
    let list_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({ "operation": "listUserOrganizations" }),
    );
    let (lreq, lm, lu, _) = first_http(&list_start);
    assert_eq!(lm, "GET");
    assert!(lu.ends_with("/organization-memberships"));
    let listed = deliver_json(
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
    assert_eq!(listed["lastWorkflowResult"]["ok"], true);
    assert_eq!(
        listed["lastWorkflowResult"]["data"]["memberships"][0]["organizationId"],
        "org-1"
    );

    // 2) updateOrgProfile
    let prof_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "updateOrgProfile",
            "organizationId": "org-1",
            "profileDocumentId": "doc-prof-1"
        }),
    );
    let (preq, pm, _, pbody) = first_http(&prof_start);
    assert_eq!(pm, "PUT");
    assert_eq!(pbody["profileDocumentId"], "doc-prof-1");
    let prof_done = deliver_json(
        &host,
        &mut state,
        preq,
        200,
        &json!({ "organizationId": "org-1", "profileDocumentId": "doc-prof-1" }),
    );
    assert_eq!(
        prof_done["lastWorkflowResult"]["data"]["profileDocumentId"],
        "doc-prof-1"
    );

    // 3) setRosterTwoFactorRequired
    let tf_start = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "setRosterTwoFactorRequired",
            "organizationId": "org-1",
            "userId": "u-2",
            "required": true
        }),
    );
    let (treq, tm, _, tbody) = first_http(&tf_start);
    assert_eq!(tm, "PUT");
    assert_eq!(tbody["required"], true);
    let tf_done = deliver_json(
        &host,
        &mut state,
        treq,
        200,
        &json!({
            "userId": "u-2",
            "status": "active",
            "isPersonalOrganizationOwner": false,
            "isSelf": false,
            "twoFactorRequired": true,
            "signingKeyFingerprint": "a".repeat(64),
            "encapsulationKeyFingerprint": "b".repeat(64),
            "createdAt": "2026-04-01T00:00:00.000Z",
            "joinedAt": "2026-04-01T00:00:00.000Z",
            "updatedAt": "2026-04-01T00:00:00.000Z"
        }),
    );
    assert_eq!(
        tf_done["lastWorkflowResult"]["data"]["rosterUser"]["twoFactorRequired"],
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

    let bad_imp = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "importVerifiedUser",
            "userId": "u-bob",
            "provenance": "link",
            "expectedSigningKeyFingerprint": "f".repeat(64)
        }),
    );
    let (breq, _, _, _) = first_http(&bad_imp);
    let bad_done = deliver_json(&host, &mut state, breq, 200, &user_id_resp);
    assert_eq!(bad_done["lastWorkflowResult"]["ok"], false);
    // Verify savepoint rolled back: bob's key MUST NOT be pinned in SQLite!
    assert_eq!(bound_user_id(&host, &mut state, &bob_fp), None);

    // Now import with matching fingerprint -> succeeds and persists pin!
    let good_imp = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "importVerifiedUser",
            "userId": "u-bob",
            "provenance": "link",
            "expectedSigningKeyFingerprint": bob_fp,
            "expectedEncapsulationKeyFingerprint": bob_kem_fp
        }),
    );
    let (greq, _, _, _) = first_http(&good_imp);
    let good_done = deliver_json(&host, &mut state, greq, 200, &user_id_resp);
    assert_eq!(good_done["lastWorkflowResult"]["ok"], true);
    // A link to Bob names this fingerprint, and so does the pin on its own.
    let fingerprint =
        user_identity_bundle_fingerprint("https://api.example", "u-bob", &bob_pk, &bob_kem);
    let imported = &good_done["lastWorkflowResult"]["data"];
    assert_eq!(imported["bundleFingerprint"], fingerprint.as_str());
    let pinned = call_ok(
        &host,
        &mut state,
        "remoteOrgWorkflow",
        &json!({
            "operation": "importVerifiedUser",
            "userId": "u-bob",
            "provenance": "link",
            "pinOnly": true
        }),
    );
    let pinned = &pinned["lastWorkflowResult"]["data"];
    assert_eq!(pinned["found"], true);
    assert_eq!(pinned["bundleFingerprint"], fingerprint.as_str());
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
    let with = |field: &str, value: Value| {
        let mut params = import_user("u-bob");
        params[field] = value;
        params
    };
    let is_confirmed = with("pinOnly", json!(true));
    for is_known in [false, true] {
        let (host, mut state) = setup_sync(true);
        if is_known {
            // Only observed: no link has confirmed him yet.
            let sign_pk =
                decode_canonical_base64(bob["signingPublicKey"].as_str().unwrap()).unwrap();
            let enc_pk =
                decode_canonical_base64(bob["encapsulationPublicKey"].as_str().unwrap()).unwrap();
            crate::test_host::set_identity_account_binding_proto(
                &host,
                &mut state,
                "https://api.example",
                "u-bob",
                (&sign_pk, &enc_pk),
                tearleads_proto::engine::v1::IdentityPinProvenance::Observed,
            );
        }
        let mut run = |params: &Value| {
            let mut answer = call_ok(&host, &mut state, "remoteOrgWorkflow", params);
            if !answer["lastWorkflowResult"].is_object() {
                let (request, _, _, _) = first_http(&answer);
                answer = deliver_json(&host, &mut state, request, 200, &bob);
            }
            answer["lastWorkflowResult"].take()
        };

        let refused = run(&with("expectedBundleFingerprint", json!("f".repeat(64))));
        assert_eq!(refused["ok"], false, "{refused}");
        let error = refused["error"].as_str().unwrap();
        assert!(error.contains("does not match expected fingerprint"));
        assert_eq!(run(&is_confirmed)["data"]["found"], false);

        let confirmed = run(&with("expectedBundleFingerprint", json!(link)));
        assert_eq!(confirmed["ok"], true, "{confirmed}");
        let known = run(&is_confirmed);
        assert_eq!(known["data"]["found"], true);
        for answer in [confirmed, known] {
            assert_eq!(answer["data"]["bundleFingerprint"], link);
        }
    }
}
