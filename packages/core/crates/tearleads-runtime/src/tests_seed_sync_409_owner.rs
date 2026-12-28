//! Two-device 409 regression test for an unsynced owner `"You"` self-contact
//! customized offline BEFORE running `seedLocalContinuity`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, upsert_attachment_blob_projection,
    upsert_pending_attachment,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::BlobStorePort as _;
use tearleads_engine::crdt::document_shape::{
    RawFieldValue, list_document_attachments, list_document_rows, read_raw_structured_fields,
};
use tearleads_engine::seed::deterministic::{derive_stable_document_id, seed_local_id};
use tearleads_engine::sync::attachments::seed_file_key;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{build_container_fixture, projection_batch};
use crate::tests_live_sync::{ORG_ID, USER_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_mutations::{ROOT_ID, upsert_root};
use crate::tests_seed_local::install_blob_key;

use super::cases::pack_seed_assets_with_files;
use super::mock_server::SeedSyncServer;
use super::reconcile_409::{RUNTIME_SEED_B, load_doc};
use super::{pump_until_idle, sha256_hex};

fn owner_self_contact_seed_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "owner": {
            "id": "maya-reyes",
            "avatar": { "file": "maya.png", "mimeType": "image/png" },
            "photos": [],
            "fields": { "firstName": "Maya", "lastName": "Reyes", "email": "maya@reyes.example" },
            "rows": [{ "recordType": "phone", "label": "Home", "value": "555-0100" }]
        }
    })
    .to_string();
    pack_seed_assets_with_files(
        &seed_json,
        &[("tearleads/maya.png", b"\x89PNG\x01\x02\x03\x04")],
    )
}

fn customize_unsynced_owner_contact_on_b(
    host_b: &NativeCallbackHost,
    state_b: &mut WasmEngineState,
    contacts_id: &str,
    owner_local: &str,
    custom_slot: &str,
) {
    let _ = call_ok(
        host_b,
        state_b,
        "upsertContainer",
        &json!({
            "id": contacts_id, "organizationId": ORG_ID, "parentId": ROOT_ID,
            "displayName": "Contacts", "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:00.000Z",
        }),
    );
    let _ = call_ok(
        host_b,
        state_b,
        "openDocumentSession",
        &json!({
            "localId": owner_local, "runtimePeerSeed": RUNTIME_SEED_B, "userId": USER_ID,
            "containerId": contacts_id, "organizationId": ORG_ID, "documentKind": "contact",
            "createIfMissing": true, "deferInitialUpdate": true,
            "initialFields": { "firstName": "You", "isSelf": "1" },
        }),
    );
    let sha = sha256_hex(b"ALEXJPEG");
    for edit in [
        json!({ "kind": "patchFields", "patch": { "firstName": "Alex", "jobTitle": "Engineer" } }),
        json!({
            "kind": "upsertRow", "rowId": "row-custom-work",
            "fields": { "recordType": "phone", "label": "Work", "value": "555-0199" },
        }),
        json!({
            "kind": "addAttachments",
            "attachments": [{
                "slotId": custom_slot, "name": "alex.jpg", "mimeType": "image/jpeg",
                "byteLength": 8, "contentSha256": sha,
            }],
        }),
    ] {
        let _ = call_ok(
            host_b,
            state_b,
            "applyDocumentSessionEdit",
            &json!({ "localId": owner_local, "edit": edit }),
        );
    }
    let storage_key = seed_file_key(&sha);
    let mut store = state_b
        .resolve_blob_encryption_raw(None)
        .unwrap()
        .open_store(host_b)
        .unwrap();
    store.write_blob(&storage_key, b"ALEXJPEG").unwrap();
    let mut storage = HostStoragePort::new(host_b);
    upsert_attachment_blob_projection(
        &mut storage,
        &AttachmentBlobProjectionRecord {
            local_id: owner_local.to_owned(),
            slot_id: custom_slot.to_owned(),
            blob_id: None,
            storage_key: storage_key.clone(),
            mime_type: Some("image/jpeg".to_owned()),
            byte_length: 8,
            content_sha256: sha.clone(),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    upsert_pending_attachment(
        &mut storage,
        &PendingAttachmentRecord {
            local_id: owner_local.to_owned(),
            slot_id: custom_slot.to_owned(),
            name: "alex.jpg".to_owned(),
            mime_type: Some("image/jpeg".to_owned()),
            storage_key,
            byte_length: 8,
            content_sha256: sha,
            created_at: "2026-04-07T00:00:00.000Z".to_owned(),
            requeued: false,
            upload: None,
        },
    )
    .unwrap();
}

fn assert_owner_contact_converged(
    host: &NativeCallbackHost,
    owner_local: &str,
    custom_slot: &str,
    label: &str,
) {
    let doc = load_doc(host, owner_local);
    let fields = read_raw_structured_fields(&doc);
    assert_eq!(
        fields.get("firstName"),
        Some(&RawFieldValue::String("Alex".to_owned())),
        "{label} lost pre-seed firstName customization"
    );
    assert_eq!(
        fields.get("jobTitle"),
        Some(&RawFieldValue::String("Engineer".to_owned())),
        "{label} lost pre-seed extra field"
    );
    assert_eq!(
        fields.get("lastName"),
        Some(&RawFieldValue::String("Reyes".to_owned())),
        "{label} missing seeded lastName"
    );
    let rows = list_document_rows(&doc);
    assert!(
        rows.iter().any(|r| r.id == "row-custom-work"
            && r.fields.get("value").map(String::as_str) == Some("555-0199")),
        "{label} lost pre-seed custom row: {rows:?}"
    );
    assert!(
        rows.iter()
            .any(|r| r.fields.get("value").map(String::as_str) == Some("555-0100")),
        "{label} missing seeded owner row: {rows:?}"
    );
    let atts = list_document_attachments(&doc);
    assert!(
        atts.iter().any(|a| a.slot_id == custom_slot),
        "{label} lost pre-seed custom photo slot: {atts:?}"
    );
    assert!(
        atts.iter().any(|a| a.slot_id == "contact-photos:portrait"),
        "{label} missing seeded portrait slot: {atts:?}"
    );
}

#[test]
fn owner_self_contact_customized_before_seed_survives_409_on_both_devices() {
    let (host_a, mut state_a, actor) = setup_authed_engine(true);
    let (host_b, mut state_b, _) = setup_authed_engine(true);
    let _ = call_ok(
        &host_b,
        &mut state_b,
        "syncInstallCredentials",
        &actor.credentials_json(RUNTIME_SEED_B),
    );
    install_blob_key(&host_a, &mut state_a, true);
    install_blob_key(&host_b, &mut state_b, true);
    upsert_root(&host_a, &mut state_a);
    upsert_root(&host_b, &mut state_b);

    let mut server = SeedSyncServer::new();
    let mut rng = HostRng::new(&host_a);
    let root_fix = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
    server.register_container_from_batch(&projection_batch(ORG_ID, &[&root_fix]));

    let signing_sk = &actor.author.signer_secret_key;
    let seed_params = |assets: Value| {
        json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
            "assets": assets,
        })
    };
    let seeded_a = call_ok(
        &host_a,
        &mut state_a,
        "seedLocalContinuity",
        &seed_params(owner_self_contact_seed_assets()),
    );
    let dataset_sha = seeded_a["datasetSha256"].as_str().unwrap();
    let contacts_id = seeded_a["contactsContainerId"].as_str().unwrap();
    let owner_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "owner").unwrap();
    let owner_doc_id = derive_stable_document_id(&owner_local);
    pump_until_idle(&host_a, &mut state_a, &mut server);
    assert!(server.created_docs.contains(&owner_doc_id));

    let custom_slot = "contact-photos:custom-alex";
    customize_unsynced_owner_contact_on_b(
        &host_b,
        &mut state_b,
        contacts_id,
        &owner_local,
        custom_slot,
    );
    let _ = call_ok(
        &host_b,
        &mut state_b,
        "seedLocalContinuity",
        &seed_params(owner_self_contact_seed_assets()),
    );
    pump_until_idle(&host_b, &mut state_b, &mut server);
    assert!(
        server.doc_create_conflicts.contains(&owner_doc_id),
        "Device B must hit 409 on owner self-contact"
    );

    let _ = call_ok(
        &host_a,
        &mut state_a,
        "syncRequestDocumentSync",
        &json!({ "localId": owner_local, "documentId": owner_doc_id }),
    );
    pump_until_idle(&host_a, &mut state_a, &mut server);

    assert_owner_contact_converged(&host_a, &owner_local, custom_slot, "dev_a");
    assert_owner_contact_converged(&host_b, &owner_local, custom_slot, "dev_b");
    assert!(
        server
            .bound_attachments
            .contains(&(owner_doc_id, custom_slot.to_owned())),
        "pre-seed custom photo must upload and bind on server: {:?}",
        server.bound_attachments
    );
    assert_eq!(
        list_queued_history_updates(
            &mut HostStoragePort::new(&host_b),
            "documents",
            &owner_local
        )
        .unwrap()
        .len(),
        0
    );
}
