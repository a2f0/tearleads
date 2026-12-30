#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_core::identity::{derive_identity_key_pairs, read_seed_phrase};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};

use crate::auth::tests_remote_auth_ops::{
    call_ok, call_raw, deliver_json, first_http, refuse_enrollment, setup_sync,
};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, TEST_USER_ID, drive_workflow, enroll_device_payload, setup_host,
};
use crate::auth::tests_remote_pairing_recovery::CLAIM_TOKEN;
use crate::host_bridge::HostStoragePort;

pub(crate) const VALID_TEST_PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

#[test]
fn remote_auth_logout_clears_local_session_on_server_5xx_and_network_error() {
    let (host, mut state) = setup_sync(true);
    assert_eq!(
        call_ok(&host, &mut state, "syncStep", &json!({}))["authenticated"],
        true
    );

    // 1) Server 500 on POST /auth/logout MUST still clear local session + invalidate runtime.
    let lo_500 = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "logout" }),
    );
    let (http_500_id, m1, u1, _) = first_http(&lo_500);
    assert_eq!(m1, "POST");
    assert!(u1.ends_with("/auth/logout"));
    let after_500 = deliver_json(
        &host,
        &mut state,
        http_500_id,
        500,
        &json!({ "error": "server error" }),
    );
    assert_eq!(after_500["lastWorkflowResult"]["ok"], false);
    assert_eq!(after_500["authenticated"], false);
    let effects1 = after_500["effects"].as_array().unwrap();
    assert!(effects1.iter().any(|e| {
        e["type"] == "invalidateSlices"
            && e["sliceKeys"]
                .as_array()
                .is_some_and(|s| s.iter().any(|v| v == "runtime"))
    }));

    // 2) Fresh authenticated session failing POST /auth/logout with network error MUST still clear local session.
    let (host2, mut state2) = setup_sync(true);
    let lo_net = call_ok(
        &host2,
        &mut state2,
        "remoteAuthWorkflow",
        &json!({ "operation": "logout" }),
    );
    let (http_net_id, _, _, _) = first_http(&lo_net);
    let after_net_err = call_ok(
        &host2,
        &mut state2,
        "syncDeliverHttpError",
        &json!({ "requestId": http_net_id, "message": "offline: connection refused" }),
    );
    assert_eq!(after_net_err["lastWorkflowResult"]["ok"], false);
    assert_eq!(after_net_err["authenticated"], false);
}

/// The notice stays, and so does the row of its folder.
#[test]
fn every_way_to_log_out_forgets_the_folder_names_that_no_notice_shows() {
    for answer in [None, Some(200), Some(500)] {
        let (host, mut state) = setup_sync(true);
        let run = |sql: &str| {
            let query = SqlQuery {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            };
            HostStoragePort::new(&host).exec(&query).unwrap().rows
        };
        let _ = run(r#"INSERT INTO "folders_left_out" VALUES
            ('kept', 'org-1', 'Taxes', 'name_kept', '2026-12-19T12:00:00.000Z'),
            ('shown', 'org-1', 'Photos', 'left_out', '2026-12-19T12:00:00.000Z')"#);
        if let Some(status) = answer {
            let logout = json!({ "operation": "logout" });
            let sent = call_ok(&host, &mut state, "remoteAuthWorkflow", &logout);
            assert_eq!(run(r#"SELECT 1 FROM "folders_left_out""#).len(), 2);
            let _ = deliver_json(&host, &mut state, first_http(&sent).0, status, &json!({}));
        } else {
            let _ = call_ok(&host, &mut state, "syncLogout", &json!({}));
        }
        let rows = run(r#"SELECT container_id AS id FROM "folders_left_out""#);
        assert_eq!(rows.len(), 1, "{answer:?}: {rows:?}");
        let id = rows[0].columns.get("id").unwrap();
        assert_eq!(*id, SqlValue::Text("shown".to_owned()));
    }
}

#[test]
fn remote_auth_login_with_two_factor_and_install_session_false() {
    let (host, mut state) = setup_sync(false);
    let (pk, sk) = ml_dsa87_keygen(&[0x33_u8; 32]).unwrap();
    let (recovery_public, recovery_secret) = ml_kem1024_keygen(&[0x33_u8; 64]).unwrap();
    let start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "login",
            "addDevice": true,
            "userId": "u-1",
            "signingPublicKeyBase64": encode_canonical_base64(&pk),
            "signingSecretKeyBase64": encode_canonical_base64(&sk),
            "recoveryPublicKeyBase64": encode_canonical_base64(&recovery_public),
            "recoverySecretKeyBase64": encode_canonical_base64(&recovery_secret),
            "twoFactor": {
                "code": "654321",
                "method": "totp",
                "rememberDevice": true,
                "singleUseDeviceToken": true
            },
            "installSession": false,
            "claimToken": CLAIM_TOKEN,
        }),
    );
    let (c_req, cm, _, _) = first_http(&start);
    assert_eq!(cm, "POST");
    let after_chal = deliver_json(
        &host,
        &mut state,
        c_req,
        200,
        &json!({ "challenge": "c".repeat(64) }),
    );
    let (v_req, _, _, v_body) = first_http(&after_chal);
    assert_eq!(v_body["twoFactor"]["code"], "654321");
    assert_eq!(v_body["twoFactor"]["method"], "totp");
    assert_eq!(v_body["twoFactor"]["rememberDevice"], true);
    assert_eq!(v_body["twoFactor"]["singleUseDeviceToken"], true);

    let done = deliver_json(
        &host,
        &mut state,
        v_req,
        200,
        &json!({
            "authenticated": true,
            "userId": "u-1",
            "token": "tok-2fa-secret",
            "wsTicket": "ws-2fa-secret",
            "twoFactorDeviceToken": "tf-dev-secret-1",
            "organizationId": "org-1",
            "rootContainerId": "ctr-1",
            "isRoot": false
        }),
    );
    let done = refuse_enrollment(&host, &mut state, &done);
    assert_eq!(done["authenticated"], false);
    let wf = &done["lastWorkflowResult"];
    assert_eq!(wf["ok"], true);
    assert_eq!(wf["sensitiveResultAvailable"], true);
    assert!(wf["data"].get("token").is_none());
    assert!(wf["data"].get("wsTicket").is_none());
    assert!(wf["data"].get("twoFactorDeviceToken").is_none());

    let claimed = call_ok(
        &host,
        &mut state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": wf["requestId"].as_u64().unwrap(), "claimToken": CLAIM_TOKEN }),
    );
    assert_eq!(claimed["data"]["token"], "tok-2fa-secret");
    assert_eq!(claimed["data"]["wsTicket"], "ws-2fa-secret");
    assert_eq!(claimed["data"]["twoFactorDeviceToken"], "tf-dev-secret-1");
}

#[test]
fn remote_auth_recover_with_seed_phrase_succeeds_redacts_secrets_and_enrolls_device() {
    let parsed = read_seed_phrase(VALID_TEST_PHRASE).unwrap();
    let derived = derive_identity_key_pairs(&parsed.entropy).unwrap();
    assert_eq!(derived.signing_public_key.len(), 2592);
    let keys = crate::auth::tests_remote_pairing_fixtures::RootKeys {
        verify: encode_canonical_base64(&derived.signing_public_key),
        sign: encode_canonical_base64(&derived.signing_secret_key),
        encap: encode_canonical_base64(&derived.encapsulation_public_key),
        decap: encode_canonical_base64(&derived.encapsulation_secret_key),
    };

    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _genesis = crate::auth::tests_remote_pairing_fixtures::enroll_root(&mut server, &keys);
    let (host, mut state) = setup_host(TEST_USER_ID, false);
    // Avoid colliding with `enroll_root`'s founding install RNG range (`1..1_000_000`).
    host.start_rng_at(2_000_001);

    // Refused locally without claimToken before any HTTP.
    let no_ct = call_raw(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({ "operation": "recoverWithSeedPhrase", "seedPhrase": VALID_TEST_PHRASE }),
    );
    assert_eq!(no_ct["ok"], false);
    assert_eq!(no_ct["code"], "invalid_params");

    let start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "recoverWithSeedPhrase",
            "seedPhrase": VALID_TEST_PHRASE,
            "label": "Recovered Laptop",
            "descriptor": { "platform": "desktop", "os": "macOS" },
            "claimToken": CLAIM_TOKEN,
        }),
    );
    let done = drive_workflow(&host, &mut state, &mut server, start);
    let wf = &done["lastWorkflowResult"];
    assert_eq!(wf["ok"], true, "seed recovery failed: {wf}");
    assert_eq!(wf["data"]["status"], "recovered");
    assert_eq!(wf["data"]["userId"], TEST_USER_ID);
    assert_eq!(wf["sensitiveResultAvailable"], true);
    assert!(wf["data"].get("token").is_none());
    assert!(wf["data"].get("wsTicket").is_none());
    assert_eq!(done["authenticated"], true);

    let claimed = call_ok(
        &host,
        &mut state,
        "takeRemoteWorkflowResult",
        &json!({ "workflowId": wf["requestId"].as_u64().unwrap(), "claimToken": CLAIM_TOKEN }),
    );
    assert!(
        claimed["data"]["token"]
            .as_str()
            .unwrap()
            .starts_with("secret-tok-")
    );
    assert!(
        claimed["data"]["wsTicket"]
            .as_str()
            .unwrap()
            .starts_with("secret-ws-")
    );
    // The served root waits for its verification.
    assert!(claimed["data"]["rootContainerId"].is_null());

    let mut storage = HostStoragePort::new(&host);
    let row = get_user_device_enrollment(&mut storage, "https://api.tearleads.test", TEST_USER_ID)
        .unwrap()
        .unwrap();
    assert_eq!(row.status, DeviceEnrollmentStatus::Enrolled);
}

#[test]
fn login_reports_session_install_skipped_on_user_id_mismatch() {
    let (host, mut state) = setup_sync(false);
    let (pk, sk) = ml_dsa87_keygen(&[0x55_u8; 32]).unwrap();
    let (recovery_public, recovery_secret) = ml_kem1024_keygen(&[0x55_u8; 64]).unwrap();
    let start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "login",
            "addDevice": true,
            "userId": "usr-different-account",
            "signingPublicKeyBase64": encode_canonical_base64(&pk),
            "signingSecretKeyBase64": encode_canonical_base64(&sk),
            "recoveryPublicKeyBase64": encode_canonical_base64(&recovery_public),
            "recoverySecretKeyBase64": encode_canonical_base64(&recovery_secret),
            "installSession": true,
            "claimToken": CLAIM_TOKEN,
        }),
    );
    let (ch_id, _, _, _) = first_http(&start);
    let after_ch = deliver_json(
        &host,
        &mut state,
        ch_id,
        200,
        &json!({ "challenge": "bb".repeat(32) }),
    );
    let (vf_id, _, _, _) = first_http(&after_ch);
    let done = deliver_json(
        &host,
        &mut state,
        vf_id,
        200,
        &json!({
            "authenticated": true,
            "token": "tok-other-account",
            "userId": "usr-different-account",
            "organizationId": "org-other",
            "rootContainerId": "ctr-other",
            "isRoot": true,
        }),
    );
    let done = refuse_enrollment(&host, &mut state, &done);
    let wf = &done["lastWorkflowResult"];
    assert_eq!(wf["ok"], true);
    assert_eq!(wf["data"]["sessionInstalled"], false);
    assert_eq!(
        wf["data"]["sessionInstallSkippedReason"],
        "user_id_mismatch"
    );
    assert_eq!(done["authenticated"], false);
}

fn assert_empty_chain_refusal(done: &Value, server: &MockAuthServer) {
    let wf = &done["lastWorkflowResult"];
    assert_eq!(wf["ok"], false, "{wf}");
    let err = wf["error"].as_str().unwrap_or("");
    assert!(
        err.contains("no device history"),
        "expected sensible user-facing refusal, got: {err}"
    );
    assert!(!err.starts_with("protocol error:"));
    assert_eq!(server.links.len(), 0);
}

#[test]
fn remote_auth_enroll_and_recovery_refuse_empty_device_chain() {
    let keys = crate::auth::tests_remote_pairing_fixtures::RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, mut state) = setup_host(TEST_USER_ID, true);
    let enroll_start = call_ok(
        &host,
        &mut state,
        "remoteAuthWorkflow",
        &enroll_device_payload(&keys, "Fresh Laptop"),
    );
    let enroll_done = drive_workflow(&host, &mut state, &mut server, enroll_start);
    assert_empty_chain_refusal(&enroll_done, &server);

    let (rec_host, mut rec_state) = setup_host(TEST_USER_ID, false);
    let rec_start = call_ok(
        &rec_host,
        &mut rec_state,
        "remoteAuthWorkflow",
        &json!({
            "operation": "recoverWithSeedPhrase",
            "seedPhrase": VALID_TEST_PHRASE,
            "label": "Recovered Laptop",
            "claimToken": CLAIM_TOKEN,
        }),
    );
    let rec_done = drive_workflow(&rec_host, &mut rec_state, &mut server, rec_start);
    assert_empty_chain_refusal(&rec_done, &server);
    assert_eq!(rec_done["authenticated"], false);
}
