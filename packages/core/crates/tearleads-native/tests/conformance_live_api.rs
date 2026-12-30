//! Live-API black-box C ABI v7 + Protobuf conformance suite.
//!
//! Runs a minimal 7-effect host driver (`conformance-helpers/driver.rs`) talking
//! ONLY through `tearleads_native_engine_proto_call` and `tearleads_proto`
//! messages — zero internal Tearleads crates — against the live `@tearleads/api`
//! server.
//!
//! Marked `#[ignore]` so plain `cargo test --workspace` stays fast and offline.
//! Run via `bun run test:rust-live-api`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    unused_crate_dependencies
)]

#[path = "conformance-helpers/abi.rs"]
mod conformance_abi;
#[path = "conformance-helpers/driver.rs"]
mod driver;

use std::fs;
use std::time::Duration;

use conformance_abi::{NativeEngineHandle, STATUS_OK, TempDir};
use driver::BlackBoxSyncDriver;
use serde_json::Value;
use tearleads_proto::engine::v1 as pb;
use tearleads_proto::v1 as pb_core;
use zeroize::Zeroizing;

struct ProvisionedAlice {
    api_origin: String,
    user_id: String,
    organization_id: String,
    root_signing_pk: Vec<u8>,
    root_signing_sk: Zeroizing<Vec<u8>>,
    root_recovery_pk: Vec<u8>,
    root_recovery_sk: Zeroizing<Vec<u8>>,
    device_id: String,
    transparency_trust_manifest_json: String,
}

/// Minimal RFC 4648 base64 decoder so this test imports zero internal core crates.
fn decode_base64(input: &str) -> Vec<u8> {
    fn val(byte: u8) -> u8 {
        match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => panic!("invalid base64 byte: {byte}"),
        }
    }
    let bytes = input.as_bytes();
    let (chunks, remainder) = bytes.as_chunks::<4>();
    assert!(remainder.is_empty(), "base64 length must be multiple of 4");
    let mut out = Vec::with_capacity(chunks.len() * 3);
    for chunk in chunks {
        let a = val(chunk[0]);
        let b = val(chunk[1]);
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2]);
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3]);
                out.push((c << 6) | d);
            }
        }
    }
    out
}

fn load_alice_provision() -> ProvisionedAlice {
    let api_origin = std::env::var("TEARLEADS_LIVE_API_ORIGIN")
        .expect("TEARLEADS_LIVE_API_ORIGIN must be set (run via `bun run test:rust-live-api`)");
    let path = std::env::var("TEARLEADS_LIVE_API_PROVISION_FILE")
        .expect("TEARLEADS_LIVE_API_PROVISION_FILE must be set");
    let json: Value =
        serde_json::from_str(&fs::read_to_string(&path).expect("read provision file"))
            .expect("parse provision json");
    let alice = json.get("alice").expect("alice object");
    let device = alice["devices"]
        .as_array()
        .expect("alice devices")
        .first()
        .expect("alice device 0");
    ProvisionedAlice {
        api_origin,
        user_id: alice["userId"].as_str().expect("userId").to_owned(),
        organization_id: alice["organizationId"]
            .as_str()
            .expect("organizationId")
            .to_owned(),
        root_signing_pk: decode_base64(
            alice["rootSigningPublicKeyB64"]
                .as_str()
                .expect("rootSigningPublicKeyB64"),
        ),
        root_signing_sk: Zeroizing::new(decode_base64(
            alice["rootSigningSecretKeyB64"]
                .as_str()
                .expect("rootSigningSecretKeyB64"),
        )),
        root_recovery_pk: decode_base64(
            alice["rootRecoveryPublicKeyB64"]
                .as_str()
                .expect("rootRecoveryPublicKeyB64"),
        ),
        root_recovery_sk: Zeroizing::new(decode_base64(
            alice["rootRecoverySecretKeyB64"]
                .as_str()
                .expect("rootRecoverySecretKeyB64"),
        )),
        device_id: device["deviceId"].as_str().expect("deviceId").to_owned(),
        transparency_trust_manifest_json: json["transparencyTrustManifestJson"]
            .as_str()
            .expect("transparencyTrustManifestJson")
            .to_owned(),
    }
}

fn extract_remote_workflow_json(
    wf: &pb::SyncWorkflowResult,
    expected_operation: &str,
) -> (u64, Value) {
    match &wf.result {
        Some(pb::sync_workflow_result::Result::RemoteWorkflow(res)) => {
            assert!(res.ok, "remote workflow failed: {:?}", res.error);
            assert_eq!(
                res.operation, expected_operation,
                "unexpected remote workflow operation"
            );
            let data: Value =
                serde_json::from_str(res.data_json.as_deref().unwrap_or("{}")).expect("parse JSON");
            (res.request_id.expect("workflow request_id"), data)
        }
        other => panic!("expected RemoteWorkflow result, got {other:?}"),
    }
}

fn run_login_and_claim(driver: &mut BlackBoxSyncDriver, alice: &ProvisionedAlice) -> String {
    let opened: pb::OpenIdentityResponse = driver.engine.call(
        "tearleads.engine.v1.EngineIdentityService/OpenIdentity",
        &pb::OpenIdentityRequest {
            key_pairs: Some(pb_core::IdentityKeyPairs {
                signing_public_key: alice.root_signing_pk.clone(),
                signing_secret_key: alice.root_signing_sk.to_vec(),
                encapsulation_public_key: alice.root_recovery_pk.clone(),
                encapsulation_secret_key: alice.root_recovery_sk.to_vec(),
            }),
        },
    );
    let root_signing_fp = opened.signing_fingerprint;
    let claim_token = "conformance-login-claim-nonce-0123456789";
    let mut login_req = pb::RemoteAuthWorkflowRequest::default();
    login_req.operation = i32::from(pb::RemoteAuthWorkflowOperation::Login);
    login_req.claim_token = Some(claim_token.to_owned());
    login_req.user_id = Some(alice.user_id.clone());
    login_req.add_device = true;
    login_req.sign_in_only = true;
    login_req.root_signing_key_fingerprint = Some(root_signing_fp.clone());
    login_req.use_open_root_identity = true;
    login_req.install_session = Some(true);
    let mut login_start: pb::RemoteAuthWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &login_req,
    );
    let login_wf = driver.run_workflow_status(
        login_start.status.take().expect("login status"),
        Duration::from_secs(10),
    );
    let (workflow_id, redacted) = extract_remote_workflow_json(&login_wf, "login");
    assert_eq!(redacted["authenticated"], Value::Bool(true));
    assert!(
        redacted.get("token").is_none_or(Value::is_null),
        "token must be redacted from SyncStatus"
    );

    let claimed: pb::TakeRemoteWorkflowResultResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/TakeRemoteWorkflowResult",
        &pb::TakeRemoteWorkflowResultRequest {
            workflow_id,
            claim_token: claim_token.to_owned(),
        },
    );
    assert!(
        claimed.found,
        "first TakeRemoteWorkflowResult must find payload"
    );
    let unredacted: Value =
        serde_json::from_str(claimed.data_json.as_deref().expect("claimed data_json"))
            .expect("parse claimed JSON");
    assert_eq!(unredacted["userId"].as_str(), Some(alice.user_id.as_str()));
    assert_eq!(
        unredacted["organizationId"].as_str(),
        Some(alice.organization_id.as_str())
    );
    assert!(
        unredacted.get("rootContainerId").is_none_or(Value::is_null),
        "login must not publish an unverified served rootContainerId"
    );
    assert_ne!(unredacted["token"].as_str().unwrap_or_default(), "");

    let replayed: pb::TakeRemoteWorkflowResultResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/TakeRemoteWorkflowResult",
        &pb::TakeRemoteWorkflowResultRequest {
            workflow_id,
            claim_token: claim_token.to_owned(),
        },
    );
    assert!(
        !replayed.found,
        "second TakeRemoteWorkflowResult must be empty"
    );
    assert!(replayed.data_json.is_none());
    root_signing_fp
}

fn verify_devices_and_org_workflows(
    driver: &mut BlackBoxSyncDriver,
    alice: &ProvisionedAlice,
    root_signing_fp: &str,
) {
    // A device list is only read for a root identity that is pinned.
    let _: pb::SetIdentityAccountBindingResponse = driver.engine.call(
        "tearleads.engine.v1.EngineOrgService/SetIdentityAccountBinding",
        &pb::SetIdentityAccountBindingRequest {
            identity_trust_domain: alice.api_origin.clone(),
            user_id: alice.user_id.clone(),
            signing_public_key: alice.root_signing_pk.clone(),
            encapsulation_public_key: alice.root_recovery_pk.clone(),
            provenance: i32::from(pb::IdentityPinProvenance::Self_),
            first_seen_at: None,
        },
    );

    let mut dev_req = pb::RemoteAuthWorkflowRequest::default();
    dev_req.operation = i32::from(pb::RemoteAuthWorkflowOperation::ListDevices);
    dev_req.user_id = Some(alice.user_id.clone());
    dev_req.signing_public_key = Some(alice.root_signing_pk.clone());
    dev_req.recovery_public_key = Some(alice.root_recovery_pk.clone());
    dev_req.root_signing_key_fingerprint = Some(root_signing_fp.to_owned());
    dev_req.use_open_root_identity = true;
    let mut list_dev: pb::RemoteAuthWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &dev_req,
    );
    let dev_wf = driver.run_workflow_status(
        list_dev.status.take().expect("listDevices status"),
        Duration::from_secs(10),
    );
    let (_, devices_json) = extract_remote_workflow_json(&dev_wf, "listDevices");
    assert!(
        devices_json["devices"]
            .as_array()
            .is_some_and(|a| a.len() >= 2)
    );

    let mut orgs_req = pb::RemoteOrgWorkflowRequest::default();
    orgs_req.operation = i32::from(pb::RemoteOrgWorkflowOperation::ListUserOrganizations);
    let mut list_orgs: pb::RemoteOrgWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &orgs_req,
    );
    let orgs_wf = driver.run_workflow_status(
        list_orgs
            .status
            .take()
            .expect("listUserOrganizations status"),
        Duration::from_secs(10),
    );
    let (_, orgs_json) = extract_remote_workflow_json(&orgs_wf, "listUserOrganizations");
    assert!(orgs_json["memberships"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|o| o["organizationId"].as_str() == Some(alice.organization_id.as_str()))
    }));

    let mut rm_req = pb::RemoteOrgWorkflowRequest::default();
    rm_req.operation = i32::from(pb::RemoteOrgWorkflowOperation::SyncReadModel);
    rm_req.organization_id = Some(alice.organization_id.clone());
    rm_req.requester_user_id = Some(alice.user_id.clone());
    let mut sync_rm: pb::RemoteOrgWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &rm_req,
    );
    let rm_wf = driver.run_workflow_status(
        sync_rm.status.take().expect("syncReadModel status"),
        Duration::from_secs(10),
    );
    let _ = extract_remote_workflow_json(&rm_wf, "syncReadModel");
    assert!(!driver.invalidated_slices.is_empty());
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_black_box_c_abi_auth_ws_org_and_sync() {
    let alice = load_alice_provision();
    let dir = TempDir::new("live-alice");
    let engine = NativeEngineHandle::open_persistent(
        &dir.path().join("vault.sqlite"),
        &[0x51_u8; 32],
        &dir.path().join("blobs"),
        None,
    );
    engine.bootstrap_engine([0x52_u8; 32], "live-conformance-ns");

    let mut driver = BlackBoxSyncDriver::new(engine, alice.api_origin.clone());
    let mut init: pb::SyncInitResponse = driver.engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &pb::SyncInitRequest {
            api_origin: alice.api_origin.clone(),
            app_kind: Some("note".to_owned()),
            user_id: alice.user_id.clone(),
            device_id: alice.device_id.clone(),
            transparency_trust_manifest_json: Some(alice.transparency_trust_manifest_json.clone()),
            loro_lifetime: None,
        },
    );
    let init_status = driver.apply_status(init.status.take().expect("SyncInit status"));
    assert_eq!(init_status.lifecycle, i32::from(pb::SyncLifecycle::Active));

    let root_signing_fp = run_login_and_claim(&mut driver, &alice);

    let mut crawl: pb::SyncRequestCrawlResponse = driver.engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl",
        &pb::SyncRequestCrawlRequest::default(),
    );
    driver.apply_status(crawl.status.take().expect("crawl status"));
    let mut stepped: pb::SyncStepResponse = driver.engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &pb::SyncStepRequest {},
    );
    driver.apply_status(stepped.status.take().expect("step status"));

    let rt_status = driver.wait_for_realtime_ready(Duration::from_secs(10));
    assert!(rt_status.authenticated);
    assert!(rt_status.tree_ready);

    verify_devices_and_org_workflows(&mut driver, &alice, &root_signing_fp);

    let mut logout: pb::SyncLogoutResponse = driver.engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &pb::SyncLogoutRequest {
            revoke_session: Some(true),
        },
    );
    let after_logout = driver.apply_status(logout.status.take().expect("logout status"));
    assert_eq!(
        after_logout.lifecycle,
        i32::from(pb::SyncLifecycle::LoggedOut)
    );
    assert!(driver.ws.is_none());
    for expected in [
        "send_http",
        "connect_web_socket",
        "send_web_socket",
        "close_web_socket",
        "invalidate_slices",
    ] {
        assert!(
            driver.observed_effects.contains(expected),
            "expected live driver to observe effect {expected}, saw {:?}",
            driver.observed_effects
        );
    }
    assert_eq!(driver.engine.close(), STATUS_OK);
}
