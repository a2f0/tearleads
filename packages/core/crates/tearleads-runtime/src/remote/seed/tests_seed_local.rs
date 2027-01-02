//! Browser-safe local Continuity seeding, verification and tamper rejection, and the
//! sync refusals that the demo shows.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::HashMap;

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    BootstrapLocalRootContainerRequest, BootstrapLocalRootContainerResponse, InstallBlobKeyRequest,
    InstallBlobKeyResponse, ListDocumentsRequest, ListDocumentsResponse,
    SeedLocalContinuityRequest, SeedLocalContinuityResponse, SeedLocalSyncRefusalsRequest,
    SeedLocalSyncRefusalsResponse, SeedVerifyLocalRequest, SeedVerifyLocalResponse,
};
use tearleads_proto::v1::{ErrorCode, ErrorResponse};
use tearleads_viewmodels::slice::SliceId;

use crate::containers::tests_proto_containers::TestRes;
use crate::host_bridge::EngineHostCallbacks;
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::LiveActor;
use crate::sync::tests_proto_sync_remote::{init_authed_sync, remote_rpc};
use crate::test_host::{
    NativeCallbackHost, assert_proto_err_tag, call_proto_ok, clear_session_proto,
};
use crate::test_host_proto::call_proto_result;
use crate::tests_proto_dispatch::ProtoHarness;

#[path = "tests_seed_sync.rs"]
pub(crate) mod sync_tests;

fn sha256_hex(bytes: &[u8]) -> String {
    hex_lower(&sha256_bytes(bytes))
}

pub(crate) fn minimal_continuity_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            {
                "id": "rosa",
                "fields": { "firstName": "Rosa", "lastName": "Diaz" },
                "rows": [
                    { "recordType": "email", "label": "Work", "value": "rosa@example.test" }
                ]
            }
        ],
        "notes": [
            { "text": "Emergency Plan\n\nKeep flashlight charged." }
        ],
        "files": [
            {
                "kind": "vehicle",
                "fields": { "make": "Honda", "model": "CR-V", "year": "2024" },
                "attachments": [
                    { "file": "sample.pdf", "mimeType": "application/pdf", "slot": "title" }
                ]
            }
        ],
        "groups": [],
        "folders": [
            {
                "name": "Household",
                "notes": [{ "text": "Groceries\n- Oats" }],
                "files": []
            }
        ]
    })
    .to_string();
    let expectations_json = r#"{"schemaVersion":1}"#.to_owned();
    let sample_pdf = b"%PDF-1.7-SAMPLE-TITLE".to_vec();
    let manifest_json = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": sha256_hex(seed_json.as_bytes()) },
            { "path": "tearleads/expectations.json", "bytes": expectations_json.len(), "sha256": sha256_hex(expectations_json.as_bytes()) },
            { "path": "tearleads/sample.pdf", "bytes": sample_pdf.len(), "sha256": sha256_hex(&sample_pdf) }
        ]
    })
    .to_string();
    json!({
        "manifest.json": encode_canonical_base64(manifest_json.as_bytes()),
        "tearleads/seed.json": encode_canonical_base64(seed_json.as_bytes()),
        "tearleads/expectations.json": encode_canonical_base64(expectations_json.as_bytes()),
        "tearleads/sample.pdf": encode_canonical_base64(&sample_pdf),
    })
}

pub(crate) fn install_blob_key(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    allow_seed: bool,
) {
    let key = [0x3C_u8; 32];
    let _ =
        crate::test_host::install_blob_key_res_proto(host, state, &key, "seed-test-ns", allow_seed)
            .unwrap();
}

/// A signed-in device with its root folder that may seed.
pub(crate) fn setup_seeding_engine() -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);
    (host, state, actor)
}

pub(crate) fn assets_value_to_proto_map(assets: &Value) -> HashMap<String, Vec<u8>> {
    assets
        .as_object()
        .expect("seed assets JSON object")
        .iter()
        .map(|(path, raw)| {
            let b64 = raw.as_str().expect("seed asset base64 string");
            let bytes = decode_canonical_base64(b64).expect("seed asset canonical base64");
            (path.clone(), bytes)
        })
        .collect()
}

pub(crate) fn seed_local_continuity_req(
    organization_id: &str,
    root_id: &str,
    writer_user_id: &str,
    signing_sk: &[u8],
    assets: &Value,
) -> SeedLocalContinuityRequest {
    let mut req = SeedLocalContinuityRequest::default();
    organization_id.clone_into(&mut req.organization_id);
    root_id.clone_into(&mut req.root_id);
    writer_user_id.clone_into(&mut req.writer_user_id);
    req.signing_private_key = signing_sk.to_vec();
    req.assets = assets_value_to_proto_map(assets);
    req
}

pub(crate) fn seed_verify_local_req(
    root_id: &str,
    writer_user_id: &str,
    signing_sk: &[u8],
    assets: &Value,
) -> SeedVerifyLocalRequest {
    let mut req = SeedVerifyLocalRequest::default();
    root_id.clone_into(&mut req.root_id);
    writer_user_id.clone_into(&mut req.writer_user_id);
    req.signing_private_key = signing_sk.to_vec();
    req.assets = assets_value_to_proto_map(assets);
    req
}

pub(crate) fn seed_local_continuity_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &SeedLocalContinuityRequest,
) -> Result<SeedLocalContinuityResponse, ErrorResponse> {
    call_proto_result(host, state, &remote_rpc("SeedLocalContinuity"), req)
}

pub(crate) fn seed_verify_local_proto(
    host: &dyn EngineHostCallbacks,
    state: &mut WasmEngineState,
    req: &SeedVerifyLocalRequest,
) -> Result<SeedVerifyLocalResponse, ErrorResponse> {
    call_proto_result(host, state, &remote_rpc("SeedVerifyLocal"), req)
}

fn assert_default_seed_blocked_and_non_escalatable(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    seed_req: &SeedLocalContinuityRequest,
) {
    let denied = seed_local_continuity_proto(host, state, seed_req).unwrap_err();
    assert_proto_err_tag(
        &denied,
        ErrorCode::InvalidArgument,
        "local_seeding_disabled",
    );
    let esc1 = crate::test_host::install_blob_key_res_proto(
        host,
        state,
        &[0x3C_u8; 32],
        "seed-test-ns",
        true,
    )
    .unwrap_err();
    assert_proto_err_tag(&esc1, ErrorCode::InvalidArgument, "local_seeding_disabled");
    // SECURITY: even after `ClearSession`, the latched false policy cannot escalate!
    clear_session_proto(host, state);
    let esc2 = crate::test_host::install_blob_key_res_proto(
        host,
        state,
        &[0x3C_u8; 32],
        "seed-test-ns",
        true,
    )
    .unwrap_err();
    assert_proto_err_tag(&esc2, ErrorCode::InvalidArgument, "local_seeding_disabled");
}

#[test]
fn local_continuity_seed_refusals_and_tamper_sensitive_verify() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut default_state = WasmEngineState::new();
    crate::test_host::migrate_schema_proto(&host, &mut default_state);
    install_blob_key(&host, &mut default_state, false);
    upsert_root(&host, &mut default_state);

    let actor = LiveActor::new(17, ORG_ID, USER_ID, "dev-seed-1");
    let signing_sk = &actor.author.signer_secret_key;
    let assets = minimal_continuity_assets();
    let seed_req = seed_local_continuity_req(ORG_ID, ROOT_ID, USER_ID, signing_sk, &assets);
    assert_default_seed_blocked_and_non_escalatable(&host, &mut default_state, &seed_req);

    // A fresh engine instance explicitly constructed with allowLocalSeeding: true succeeds.
    let mut state = WasmEngineState::new();
    install_blob_key(&host, &mut state, true);
    state.primary_doc_cache.insert(
        ROOT_ID.to_owned(),
        "fp".to_owned(),
        Some("stale".to_owned()),
    );

    let seeded = seed_local_continuity_proto(&host, &mut state, &seed_req).unwrap();
    assert!(seeded.documents_created >= 3);
    assert!(seeded.folders_created >= 1);
    assert_eq!(seeded.attachments_written, 1);
    assert!(matches!(
        state.primary_doc_cache.get(ROOT_ID, "fp"),
        crate::session_state::PrimaryDocCacheLookup::Miss
    ));

    // Verification passes against untampered seeded DB + encrypted blobs!
    let verify_req = seed_verify_local_req(ROOT_ID, USER_ID, signing_sk, &assets);
    let verified = seed_verify_local_proto(&host, &mut state, &verify_req).unwrap();
    assert!(verified.verified);
    assert!(verified.documents_verified >= 3);
    assert_eq!(verified.attachments_verified, 1);

    // SECURITY: tampering a seeded document causes seedVerifyLocal to fail!
    let docs: ListDocumentsResponse = call_proto_ok(
        &host,
        &mut state,
        "tearleads.engine.v1.EngineDocumentService/ListDocuments",
        &ListDocumentsRequest {
            container_id: ROOT_ID.to_owned(),
        },
    );
    let first_local_id = docs.documents[0].local_id.clone();
    crate::test_host::save_doc_proto(
        &host,
        &mut state,
        &first_local_id,
        (None, None, None),
        (RUNTIME_SEED, "TAMPERED CONTENT"),
    );
    let tampered_verify = seed_verify_local_proto(&host, &mut state, &verify_req).unwrap_err();
    assert_proto_err_tag(
        &tampered_verify,
        ErrorCode::Internal,
        "seed_verification_failed",
    );
    // For what it says, and not for a folder that the save has lost.
    assert!(
        tampered_verify.message.contains("Fixture content differs"),
        "{}",
        tampered_verify.message
    );

    // Local sync refusals seeds all 17 fixtures (16 scenarios + notice) cleanly!
    let refusals: SeedLocalSyncRefusalsResponse = call_proto_ok(
        &host,
        &mut state,
        &remote_rpc("SeedLocalSyncRefusals"),
        &SeedLocalSyncRefusalsRequest {
            organization_id: ORG_ID.to_owned(),
            root_id: ROOT_ID.to_owned(),
            target_folder_id: None,
            signing_private_key: actor.author.signer_secret_key.to_vec(),
            include_local_sync_notice: Some(true),
        },
    );
    assert_eq!(refusals.fixture_count, 17);
    assert!(refusals.notice_id.is_some());
    assert!(
        refusals
            .blocked_container_create_ids
            .as_ref()
            .is_some_and(|ids| !ids.foreign_parent.is_empty())
    );
}

#[test]
fn refusals_are_seeded_only_after_the_host_allowed_it() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    init_authed_sync(&mut h)?;
    let (_, sk) = ml_dsa87_keygen(&[0x77; 32])?;
    let seed_req = SeedLocalSyncRefusalsRequest {
        organization_id: "org-seed".to_owned(),
        root_id: "root-seed".to_owned(),
        target_folder_id: None,
        signing_private_key: sk,
        include_local_sync_notice: Some(true),
    };
    h.expect_err(
        &remote_rpc("SeedLocalSyncRefusals"),
        &seed_req,
        ErrorCode::InvalidArgument,
    )?;

    let _: InstallBlobKeyResponse = h.call(
        "tearleads.engine.v1.EngineSystemService/InstallBlobKey",
        &InstallBlobKeyRequest {
            blob_key: vec![0x22; 32],
            blob_namespace: "ns-seed".to_owned(),
            allow_local_seeding: true,
        },
    )?;
    let mut boot_seed = BootstrapLocalRootContainerRequest::default();
    boot_seed.container_id = Some("root-seed".to_owned());
    boot_seed.organization_id = Some("org-seed".to_owned());
    let _: BootstrapLocalRootContainerResponse = h.call(
        "tearleads.engine.v1.EngineContainerService/BootstrapLocalRootContainer",
        &boot_seed,
    )?;
    let rev_before = h.state.slice_revision(SliceId::SyncQueues).0;
    let seeded: SeedLocalSyncRefusalsResponse =
        h.call(&remote_rpc("SeedLocalSyncRefusals"), &seed_req)?;
    assert!(seeded.fixture_count > 0);
    assert!(seeded.notice_id.is_some());
    assert!(h.state.slice_revision(SliceId::SyncQueues).0 > rev_before);
    Ok(())
}
