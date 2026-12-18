//! Live-API black-box C ABI v6 + Protobuf conformance suite.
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
use tearleads_proto::engine::v1::{
    InstallBlobKeyRequest, InstallBlobKeyResponse, MigrateSchemaRequest, MigrateSchemaResponse,
    RemoteAuthWorkflowOperation, RemoteAuthWorkflowRequest, RemoteAuthWorkflowResponse,
    RemoteOrgWorkflowOperation, RemoteOrgWorkflowRequest, RemoteOrgWorkflowResponse,
    SyncInitRequest, SyncInitResponse, SyncLifecycle, SyncLogoutRequest, SyncLogoutResponse,
    SyncRequestCrawlRequest, SyncRequestCrawlResponse, SyncStepRequest, SyncStepResponse,
    SyncWorkflowResult, TakeRemoteWorkflowResultRequest, TakeRemoteWorkflowResultResponse,
    sync_workflow_result,
};
use zeroize::Zeroizing;

struct ProvisionedAlice {
    api_origin: String,
    user_id: String,
    organization_id: String,
    root_container_id: String,
    root_signing_pk: Vec<u8>,
    root_recovery_pk: Vec<u8>,
    device_id: String,
    signing_pk: Vec<u8>,
    signing_sk: Zeroizing<Vec<u8>>,
    enc_sk: Zeroizing<Vec<u8>>,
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
        root_container_id: alice["rootContainerId"]
            .as_str()
            .expect("rootContainerId")
            .to_owned(),
        root_signing_pk: decode_base64(
            alice["rootSigningPublicKeyB64"]
                .as_str()
                .expect("rootSigningPublicKeyB64"),
        ),
        root_recovery_pk: decode_base64(
            alice["rootRecoveryPublicKeyB64"]
                .as_str()
                .expect("rootRecoveryPublicKeyB64"),
        ),
        device_id: device["deviceId"].as_str().expect("deviceId").to_owned(),
        signing_pk: decode_base64(
            device["signingPublicKeyB64"]
                .as_str()
                .expect("signingPublicKeyB64"),
        ),
        signing_sk: Zeroizing::new(decode_base64(
            device["signingSecretKeyB64"]
                .as_str()
                .expect("signingSecretKeyB64"),
        )),
        enc_sk: Zeroizing::new(decode_base64(
            device["encapsulationSecretKeyB64"]
                .as_str()
                .expect("encapsulationSecretKeyB64"),
        )),
    }
}

fn extract_remote_workflow_json(wf: &SyncWorkflowResult) -> (u64, Value) {
    match &wf.result {
        Some(sync_workflow_result::Result::RemoteWorkflow(res)) => {
            assert!(res.ok, "remote workflow failed: {:?}", res.error);
            let data: Value =
                serde_json::from_str(res.data_json.as_deref().unwrap_or("{}")).expect("parse JSON");
            (res.request_id.expect("workflow request_id"), data)
        }
        other => panic!("expected RemoteWorkflow result, got {other:?}"),
    }
}

fn run_login_and_claim(driver: &mut BlackBoxSyncDriver, alice: &ProvisionedAlice) {
    let claim_token = "conformance-login-claim-nonce-0123456789";
    let login_idx = driver.observed_workflows.len();
    let mut login_req = RemoteAuthWorkflowRequest::default();
    login_req.operation = i32::from(RemoteAuthWorkflowOperation::Login);
    login_req.claim_token = Some(claim_token.to_owned());
    login_req.user_id = Some(alice.user_id.clone());
    login_req.signing_public_key = Some(alice.signing_pk.clone());
    login_req.signing_secret_key = Some(alice.signing_sk.to_vec());
    login_req.install_session = Some(true);
    let mut login_start: RemoteAuthWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &login_req,
    );
    driver.apply_status(login_start.status.take().expect("login status"));
    let login_wf = driver.wait_for_workflow(login_idx, Duration::from_secs(10));
    let (workflow_id, redacted) = extract_remote_workflow_json(&login_wf);
    assert_eq!(redacted["authenticated"], Value::Bool(true));
    assert!(
        redacted.get("token").is_none_or(Value::is_null),
        "token must be redacted from SyncStatus"
    );

    let claimed: TakeRemoteWorkflowResultResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/TakeRemoteWorkflowResult",
        &TakeRemoteWorkflowResultRequest {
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
    assert_eq!(
        unredacted["rootContainerId"].as_str(),
        Some(alice.root_container_id.as_str())
    );
    assert_ne!(unredacted["token"].as_str().unwrap_or_default(), "");

    let replayed: TakeRemoteWorkflowResultResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/TakeRemoteWorkflowResult",
        &TakeRemoteWorkflowResultRequest {
            workflow_id,
            claim_token: claim_token.to_owned(),
        },
    );
    assert!(
        !replayed.found,
        "second TakeRemoteWorkflowResult must be empty"
    );
    assert!(replayed.data_json.is_none());
}

fn verify_devices_and_org_workflows(driver: &mut BlackBoxSyncDriver, alice: &ProvisionedAlice) {
    let ds_idx = driver.observed_workflows.len();
    let mut ds_req = RemoteAuthWorkflowRequest::default();
    ds_req.operation = i32::from(RemoteAuthWorkflowOperation::DeviceStateRead);
    ds_req.user_id = Some(alice.user_id.clone());
    ds_req.signing_public_key = Some(alice.root_signing_pk.clone());
    ds_req.recovery_public_key = Some(alice.root_recovery_pk.clone());
    ds_req.self_pin_root = true;
    let mut device_state_started: RemoteAuthWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &ds_req,
    );
    driver.apply_status(
        device_state_started
            .status
            .take()
            .expect("deviceStateRead status"),
    );
    let _ =
        extract_remote_workflow_json(&driver.wait_for_workflow(ds_idx, Duration::from_secs(10)));

    let dev_idx = driver.observed_workflows.len();
    let mut dev_req = RemoteAuthWorkflowRequest::default();
    dev_req.operation = i32::from(RemoteAuthWorkflowOperation::ListDevices);
    dev_req.user_id = Some(alice.user_id.clone());
    dev_req.signing_public_key = Some(alice.root_signing_pk.clone());
    dev_req.recovery_public_key = Some(alice.root_recovery_pk.clone());
    dev_req.unwrap_secret_key = Some(alice.enc_sk.to_vec());
    let mut list_dev: RemoteAuthWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteAuthWorkflow",
        &dev_req,
    );
    driver.apply_status(list_dev.status.take().expect("listDevices status"));
    let (_, devices_json) =
        extract_remote_workflow_json(&driver.wait_for_workflow(dev_idx, Duration::from_secs(10)));
    assert!(
        devices_json["devices"]
            .as_array()
            .is_some_and(|a| a.len() >= 2)
    );

    let orgs_idx = driver.observed_workflows.len();
    let mut orgs_req = RemoteOrgWorkflowRequest::default();
    orgs_req.operation = i32::from(RemoteOrgWorkflowOperation::ListUserOrganizations);
    let mut list_orgs: RemoteOrgWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &orgs_req,
    );
    driver.apply_status(
        list_orgs
            .status
            .take()
            .expect("listUserOrganizations status"),
    );
    let (_, orgs_json) =
        extract_remote_workflow_json(&driver.wait_for_workflow(orgs_idx, Duration::from_secs(10)));
    assert!(orgs_json["memberships"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|o| o["organizationId"].as_str() == Some(alice.organization_id.as_str()))
    }));

    let rm_idx = driver.observed_workflows.len();
    let mut rm_req = RemoteOrgWorkflowRequest::default();
    rm_req.operation = i32::from(RemoteOrgWorkflowOperation::SyncReadModel);
    rm_req.organization_id = Some(alice.organization_id.clone());
    rm_req.requester_user_id = Some(alice.user_id.clone());
    let mut sync_rm: RemoteOrgWorkflowResponse = driver.engine.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteOrgWorkflow",
        &rm_req,
    );
    driver.apply_status(sync_rm.status.take().expect("syncReadModel status"));
    let _ =
        extract_remote_workflow_json(&driver.wait_for_workflow(rm_idx, Duration::from_secs(10)));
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
    let _: MigrateSchemaResponse = engine.call(
        "tearleads.engine.v1.EngineSystemService/MigrateSchema",
        &MigrateSchemaRequest {},
    );
    let _: InstallBlobKeyResponse = engine.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x52_u8; 32],
            blob_namespace: "live-conformance-ns".to_owned(),
            allow_local_seeding: false,
        },
    );

    let mut driver = BlackBoxSyncDriver::new(engine);
    let mut init: SyncInitResponse = driver.engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: alice.api_origin.clone(),
            app_kind: Some("note".to_owned()),
            user_id: alice.user_id.clone(),
            device_id: alice.device_id.clone(),
        },
    );
    let init_status = driver.apply_status(init.status.take().expect("SyncInit status"));
    assert_eq!(init_status.lifecycle, i32::from(SyncLifecycle::Active));

    run_login_and_claim(&mut driver, &alice);

    let mut crawl: SyncRequestCrawlResponse = driver.engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncRequestCrawl",
        &SyncRequestCrawlRequest::default(),
    );
    driver.apply_status(crawl.status.take().expect("crawl status"));
    let mut stepped: SyncStepResponse = driver.engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncStep",
        &SyncStepRequest {},
    );
    driver.apply_status(stepped.status.take().expect("step status"));

    let rt_status = driver.wait_for_realtime_ready(Duration::from_secs(10));
    assert!(rt_status.authenticated);
    assert!(rt_status.tree_ready);

    verify_devices_and_org_workflows(&mut driver, &alice);

    let mut logout: SyncLogoutResponse = driver.engine.call(
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &SyncLogoutRequest {
            revoke_session: Some(true),
        },
    );
    let after_logout = driver.apply_status(logout.status.take().expect("logout status"));
    assert_eq!(after_logout.lifecycle, i32::from(SyncLifecycle::LoggedOut));
    assert!(driver.ws.is_none());
    assert_eq!(driver.engine.close(), STATUS_OK);
}
