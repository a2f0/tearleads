//! Browser-safe local Continuity seeding, verification and tamper rejection, and the
//! sync refusals that the demo shows.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::{
    BootstrapLocalRootContainerRequest, BootstrapLocalRootContainerResponse, InstallBlobKeyRequest,
    InstallBlobKeyResponse, ListDocumentsRequest, ListDocumentsResponse,
    SeedLocalSyncRefusalsRequest, SeedLocalSyncRefusalsResponse,
};
use tearleads_proto::v1::ErrorCode;
use tearleads_viewmodels::slice::SliceId;

use crate::containers::tests_proto_containers::TestRes;
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID};
use crate::sync::tests_live_sync_fixtures::{LiveActor, call_cmd, call_ok};
use crate::sync::tests_proto_sync_remote::{init_authed_sync, remote_rpc};
use crate::test_host::{NativeCallbackHost, call_proto_ok, clear_session_proto};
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
    let _ = call_ok(
        host,
        state,
        "installBlobKey",
        &json!({
            "blobKeyBase64": encode_canonical_base64(&key),
            "blobNamespace": "seed-test-ns",
            "allowLocalSeeding": allow_seed,
        }),
    );
}

fn assert_default_seed_blocked_and_non_escalatable(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    seed_params: &Value,
) {
    let denied = call_cmd(host, state, "seedLocalContinuity", seed_params);
    assert_eq!(denied["ok"], false);
    assert_eq!(denied["code"], "local_seeding_disabled");
    let esc_params = json!({ "blobKeyBase64": encode_canonical_base64(&[0x3C_u8; 32]), "blobNamespace": "seed-test-ns", "allowLocalSeeding": true });
    let esc1 = call_cmd(host, state, "installBlobKey", &esc_params);
    assert_eq!(esc1["ok"], false);
    assert_eq!(esc1["code"], "local_seeding_disabled");
    // SECURITY: even after `ClearSession`, the latched false policy cannot escalate!
    clear_session_proto(host, state);
    let esc2 = call_cmd(host, state, "installBlobKey", &esc_params);
    assert_eq!(esc2["ok"], false);
    assert_eq!(esc2["code"], "local_seeding_disabled");
}

#[test]
fn local_continuity_seed_refusals_and_tamper_sensitive_verify() {
    let host = NativeCallbackHost::open_memory().unwrap();
    let mut default_state = WasmEngineState::new();
    let _ = call_ok(&host, &mut default_state, "migrateSchema", &json!({}));
    install_blob_key(&host, &mut default_state, false);
    upsert_root(&host, &mut default_state);

    let actor = LiveActor::new(17, ORG_ID, USER_ID, "dev-seed-1");
    let signing_sk_b64 = encode_canonical_base64(&actor.author.signer_secret_key);
    let assets = minimal_continuity_assets();
    let seed_params = json!({ "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID, "signingPrivateKeyBase64": signing_sk_b64, "assets": assets });
    assert_default_seed_blocked_and_non_escalatable(&host, &mut default_state, &seed_params);

    // A fresh engine instance explicitly constructed with allowLocalSeeding: true succeeds.
    let mut state = WasmEngineState::new();
    install_blob_key(&host, &mut state, true);
    state.primary_doc_cache.insert(
        ROOT_ID.to_owned(),
        "fp".to_owned(),
        Some("stale".to_owned()),
    );

    let seeded = call_ok(&host, &mut state, "seedLocalContinuity", &seed_params);
    assert!(seeded["documentsCreated"].as_u64().unwrap() >= 3);
    assert!(seeded["foldersCreated"].as_u64().unwrap() >= 1);
    assert_eq!(seeded["attachmentsWritten"], 1);
    assert!(matches!(
        state.primary_doc_cache.get(ROOT_ID, "fp"),
        crate::session_state::PrimaryDocCacheLookup::Miss
    ));

    // Verification passes against untampered seeded DB + encrypted blobs!
    let verified = call_ok(
        &host,
        &mut state,
        "seedVerifyLocal",
        &json!({
            "rootId": ROOT_ID,
            "writerUserId": USER_ID,
            "signingPrivateKeyBase64": signing_sk_b64,
            "assets": assets,
        }),
    );
    assert_eq!(verified["verified"], true);
    assert!(verified["documentsVerified"].as_u64().unwrap() >= 3);
    assert_eq!(verified["attachmentsVerified"], 1);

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
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": first_local_id,
            "text": "TAMPERED CONTENT",
            "runtimePeerSeed": RUNTIME_SEED,
        }),
    );
    let tampered_verify = call_cmd(
        &host,
        &mut state,
        "seedVerifyLocal",
        &json!({
            "rootId": ROOT_ID,
            "writerUserId": USER_ID,
            "signingPrivateKeyBase64": signing_sk_b64,
            "assets": assets,
        }),
    );
    assert_eq!(tampered_verify["ok"], false);
    assert_eq!(tampered_verify["code"], "seed_verification_failed");
    // For what it says, and not for a folder that the save has lost.
    let reason = tampered_verify["message"].as_str().unwrap();
    assert!(reason.contains("Fixture content differs"), "{reason}");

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
