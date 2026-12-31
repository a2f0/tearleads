#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_core::identity::{derive_identity_key_pairs, read_seed_phrase};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1::ErrorCode;

use crate::auth::tests_remote_auth_ops::{open_seeded_identity, refuse_enrollment, setup_sync};
use crate::auth::tests_remote_pairing_fixtures::{
    MockAuthServer, RootKeys, TEST_USER_ID, drive_workflow_proto, enroll_root, setup_host,
    start_enroll_device_proto,
};
use crate::auth::tests_remote_pairing_recovery::CLAIM_TOKEN;
use crate::host_bridge::HostStoragePort;
use crate::test_host::{
    assert_proto_err_tag, auth_op_proto, auth_op_req, deliver_http_json_proto, find_proto_http,
    last_remote_workflow_result, parse_workflow_data_json, remote_auth_proto,
    remote_auth_res_proto, sync_deliver_http_error_proto, sync_logout_proto, sync_step_proto,
    take_remote_data_proto,
};

pub(crate) const VALID_TEST_PHRASE: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

#[test]
fn remote_auth_logout_clears_local_session_on_server_5xx_and_network_error() {
    let (host, mut state) = setup_sync(true);
    assert!(sync_step_proto(&host, &mut state).authenticated);

    // 1) Server 500 on POST /auth/logout MUST still clear local session + invalidate runtime.
    let lo_500 = auth_op_proto(&host, &mut state, pb::RemoteAuthWorkflowOperation::Logout);
    let (http_500_id, m1, u1, _) = find_proto_http(&lo_500).unwrap();
    assert_eq!(m1, "POST");
    assert!(u1.ends_with("/auth/logout"));
    let after_500 = deliver_http_json_proto(
        &host,
        &mut state,
        http_500_id,
        500,
        &json!({ "error": "server error" }),
    );
    assert!(!last_remote_workflow_result(&after_500).ok);
    assert!(!after_500.authenticated);
    assert!(after_500.effects.iter().any(|e| matches!(
        &e.effect,
        Some(pb::host_effect::Effect::InvalidateSlices(s))
            if s.slice_keys.iter().any(|v| v == "runtime")
    )));

    // 2) Fresh authenticated session failing POST /auth/logout with network error MUST still clear local session.
    let (host2, mut state2) = setup_sync(true);
    let lo_net = auth_op_proto(&host2, &mut state2, pb::RemoteAuthWorkflowOperation::Logout);
    let (http_net_id, _, _, _) = find_proto_http(&lo_net).unwrap();
    let after_net_err = sync_deliver_http_error_proto(
        &host2,
        &mut state2,
        http_net_id,
        "offline: connection refused",
    );
    assert!(!last_remote_workflow_result(&after_net_err).ok);
    assert!(!after_net_err.authenticated);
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
            let sent = auth_op_proto(&host, &mut state, pb::RemoteAuthWorkflowOperation::Logout);
            assert_eq!(run(r#"SELECT 1 FROM "folders_left_out""#).len(), 2);
            let (req_id, ..) = find_proto_http(&sent).unwrap();
            let _ = deliver_http_json_proto(&host, &mut state, req_id, status, &json!({}));
        } else {
            let _ = sync_logout_proto(&host, &mut state);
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
    let fp = open_seeded_identity(&host, &mut state, 0x33, 0x33);
    let mut req = auth_op_req(pb::RemoteAuthWorkflowOperation::Login);
    req.add_device = true;
    req.user_id = Some("u-1".to_owned());
    req.use_open_root_identity = true;
    req.root_signing_key_fingerprint = Some(fp);
    req.two_factor = Some(pb::RemoteTwoFactorInput {
        code: "654321".to_owned(),
        method: pb::RemoteTwoFactorMethod::Totp as i32,
        remember_device: true,
        single_use_device_token: true,
    });
    req.install_session = Some(false);
    req.claim_token = Some(CLAIM_TOKEN.to_owned());
    let start = remote_auth_proto(&host, &mut state, &req);
    let (c_req, cm, _, _) = find_proto_http(&start).unwrap();
    assert_eq!(cm, "POST");
    let after_chal = deliver_http_json_proto(
        &host,
        &mut state,
        c_req,
        200,
        &json!({ "challenge": "c".repeat(64) }),
    );
    let (v_req, _, _, v_body) = find_proto_http(&after_chal).unwrap();
    assert_eq!(v_body["twoFactor"]["code"], "654321");
    assert_eq!(v_body["twoFactor"]["method"], "totp");
    assert_eq!(v_body["twoFactor"]["rememberDevice"], true);
    assert_eq!(v_body["twoFactor"]["singleUseDeviceToken"], true);

    let done = deliver_http_json_proto(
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
    assert!(!done.authenticated);
    let wf = last_remote_workflow_result(&done);
    assert!(wf.ok);
    assert_eq!(wf.sensitive_result_available, Some(true));
    let wf_data = parse_workflow_data_json(wf);
    assert!(wf_data.get("token").is_none());
    assert!(wf_data.get("wsTicket").is_none());
    assert!(wf_data.get("twoFactorDeviceToken").is_none());

    let claimed_data =
        take_remote_data_proto(&host, &mut state, wf.request_id.unwrap(), CLAIM_TOKEN);
    assert_eq!(claimed_data["token"], "tok-2fa-secret");
    assert_eq!(claimed_data["wsTicket"], "ws-2fa-secret");
    assert_eq!(claimed_data["twoFactorDeviceToken"], "tf-dev-secret-1");
}

#[test]
fn remote_auth_recover_with_seed_phrase_succeeds_redacts_secrets_and_enrolls_device() {
    let parsed = read_seed_phrase(VALID_TEST_PHRASE).unwrap();
    let derived = derive_identity_key_pairs(&parsed.entropy).unwrap();
    assert_eq!(derived.signing_public_key.len(), 2592);
    let keys = RootKeys {
        verify: encode_canonical_base64(&derived.signing_public_key),
        sign: encode_canonical_base64(&derived.signing_secret_key),
        encap: encode_canonical_base64(&derived.encapsulation_public_key),
        decap: encode_canonical_base64(&derived.encapsulation_secret_key),
    };

    let mut server = MockAuthServer::new(TEST_USER_ID);
    let _genesis = enroll_root(&mut server, &keys);
    let (host, mut state) = setup_host(TEST_USER_ID, false);
    // Avoid colliding with `enroll_root`'s founding install RNG range (`1..1_000_000`).
    host.start_rng_at(2_000_001);

    // Refused locally without claimToken before any HTTP.
    let mut rec_req = auth_op_req(pb::RemoteAuthWorkflowOperation::RecoverWithSeedPhrase);
    rec_req.seed_phrase = Some(VALID_TEST_PHRASE.to_owned());
    let no_ct = remote_auth_res_proto(&host, &mut state, &rec_req).unwrap_err();
    assert_proto_err_tag(&no_ct, ErrorCode::InvalidArgument, "invalid_params");

    rec_req.label = Some("Recovered Laptop".to_owned());
    rec_req.descriptor = Some(pb::RemoteDeviceDescriptor {
        platform: pb::RemoteDevicePlatform::Desktop as i32,
        os: Some("macOS".to_owned()),
    });
    rec_req.claim_token = Some(CLAIM_TOKEN.to_owned());
    let start = remote_auth_proto(&host, &mut state, &rec_req);
    let done = drive_workflow_proto(&host, &mut state, &mut server, start);
    let wf = last_remote_workflow_result(&done);
    assert!(wf.ok, "seed recovery failed: {wf:?}");
    let wf_data = parse_workflow_data_json(wf);
    assert_eq!(wf_data["status"], "recovered");
    assert_eq!(wf_data["userId"], TEST_USER_ID);
    assert_eq!(wf.sensitive_result_available, Some(true));
    assert!(wf_data.get("token").is_none());
    assert!(wf_data.get("wsTicket").is_none());
    assert!(done.authenticated);

    let claimed_data =
        take_remote_data_proto(&host, &mut state, wf.request_id.unwrap(), CLAIM_TOKEN);
    assert!(
        claimed_data["token"]
            .as_str()
            .unwrap()
            .starts_with("secret-tok-")
    );
    assert!(
        claimed_data["wsTicket"]
            .as_str()
            .unwrap()
            .starts_with("secret-ws-")
    );
    // The served root waits for its verification.
    assert!(claimed_data["rootContainerId"].is_null());

    let mut storage = HostStoragePort::new(&host);
    let row = get_user_device_enrollment(&mut storage, "https://api.tearleads.test", TEST_USER_ID)
        .unwrap()
        .unwrap();
    assert_eq!(row.status, DeviceEnrollmentStatus::Enrolled);
}

#[test]
fn login_reports_session_install_skipped_on_user_id_mismatch() {
    let (host, mut state) = setup_sync(false);
    let fp = open_seeded_identity(&host, &mut state, 0x55, 0x55);
    let mut req = auth_op_req(pb::RemoteAuthWorkflowOperation::Login);
    req.add_device = true;
    req.user_id = Some("usr-different-account".to_owned());
    req.use_open_root_identity = true;
    req.root_signing_key_fingerprint = Some(fp);
    req.install_session = Some(true);
    req.claim_token = Some(CLAIM_TOKEN.to_owned());
    let start = remote_auth_proto(&host, &mut state, &req);
    let (ch_id, ..) = find_proto_http(&start).unwrap();
    let after_ch = deliver_http_json_proto(
        &host,
        &mut state,
        ch_id,
        200,
        &json!({ "challenge": "bb".repeat(32) }),
    );
    let (vf_id, ..) = find_proto_http(&after_ch).unwrap();
    let done = deliver_http_json_proto(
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
    let wf = last_remote_workflow_result(&done);
    assert!(wf.ok);
    let wf_data = parse_workflow_data_json(wf);
    assert_eq!(wf_data["sessionInstalled"], false);
    assert_eq!(wf_data["sessionInstallSkippedReason"], "user_id_mismatch");
    assert!(!done.authenticated);
}

fn assert_empty_chain_refusal(done: &pb::SyncStatus, server: &MockAuthServer) {
    let wf = last_remote_workflow_result(done);
    assert!(!wf.ok, "{wf:?}");
    let err = wf.error.as_deref().unwrap_or("");
    assert!(
        err.contains("no device history"),
        "expected sensible user-facing refusal, got: {err}"
    );
    assert!(!err.starts_with("protocol error:"));
    assert_eq!(server.links.len(), 0);
}

#[test]
fn remote_auth_enroll_and_recovery_refuse_empty_device_chain() {
    let keys = RootKeys::new();
    let mut server = MockAuthServer::new(TEST_USER_ID);
    let (host, mut state) = setup_host(TEST_USER_ID, true);
    let enroll_start = start_enroll_device_proto(&host, &mut state, &keys, "Fresh Laptop");
    let enroll_done = drive_workflow_proto(&host, &mut state, &mut server, enroll_start);
    assert_empty_chain_refusal(&enroll_done, &server);

    let (rec_host, mut rec_state) = setup_host(TEST_USER_ID, false);
    let mut rec_req = auth_op_req(pb::RemoteAuthWorkflowOperation::RecoverWithSeedPhrase);
    rec_req.seed_phrase = Some(VALID_TEST_PHRASE.to_owned());
    rec_req.label = Some("Recovered Laptop".to_owned());
    rec_req.claim_token = Some(CLAIM_TOKEN.to_owned());
    let rec_start = remote_auth_proto(&rec_host, &mut rec_state, &rec_req);
    let rec_done = drive_workflow_proto(&rec_host, &mut rec_state, &mut server, rec_start);
    assert_empty_chain_refusal(&rec_done, &server);
    assert!(!rec_done.authenticated);
}
