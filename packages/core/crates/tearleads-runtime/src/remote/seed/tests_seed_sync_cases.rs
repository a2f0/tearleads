//! End-to-end runtime tests for `seedLocalContinuity` placement ordering,
//! pre-upload move/Trash cancellation of seeded folder links, and
//! `applyMemberAdditions` queued delta draining.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::{get_document_projection, list_document_container_links};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::auth::derive_system_container_id;
use tearleads_engine::crdt::document_shape::read_document_text;
use tearleads_engine::seed::deterministic::{
    derive_organization_trash_system_slot, derive_stable_document_id, seed_folder_id, seed_local_id,
};

use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::seed::tests_seed_local::install_blob_key;
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, USER_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{LiveActor, call_ok};
use crate::test_host::NativeCallbackHost;

use super::mock_server::SeedSyncServer;
use super::{pump_until_idle, sha256_hex};

pub(super) fn pack_seed_assets_with_files(seed_json: &str, extras: &[(&str, &[u8])]) -> Value {
    let expectations = r#"{"schemaVersion":10}"#;
    let mut manifest_files = vec![
        json!({ "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": sha256_hex(seed_json.as_bytes()) }),
        json!({ "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": sha256_hex(expectations.as_bytes()) }),
    ];
    let mut bundle = serde_json::Map::new();
    bundle.insert(
        "tearleads/seed.json".to_owned(),
        json!(encode_canonical_base64(seed_json.as_bytes())),
    );
    bundle.insert(
        "tearleads/expectations.json".to_owned(),
        json!(encode_canonical_base64(expectations.as_bytes())),
    );
    for (path, bytes) in extras {
        manifest_files
            .push(json!({ "path": path, "bytes": bytes.len(), "sha256": sha256_hex(bytes) }));
        bundle.insert((*path).to_owned(), json!(encode_canonical_base64(bytes)));
    }
    let manifest = json!({ "files": manifest_files }).to_string();
    bundle.insert(
        "manifest.json".to_owned(),
        json!(encode_canonical_base64(manifest.as_bytes())),
    );
    Value::Object(bundle)
}

fn linked_note_seed_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "notes": [{ "id": "shared-note", "text": "Promote before link" }],
        "folders": [{ "name": "Target", "linkedDocuments": ["shared-note"], "notes": [], "files": [] }]
    })
    .to_string();
    pack_seed_assets_with_files(&seed_json, &[])
}

pub(super) fn additions_seed_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [{
            "id": "rosa",
            "fields": { "firstName": "Rosa", "lastName": "Diaz" },
            "rows": [{ "recordType": "email", "label": "Home", "value": "rosa@example.test" }]
        }],
        "notes": [{ "text": "Standalone note\nKeep synced." }],
        "files": [{
            "id": "car-title",
            "kind": "vehicle",
            "fields": { "make": "Honda", "model": "CR-V", "year": "2024" },
            "attachments": [{ "file": "title.pdf", "mimeType": "application/pdf", "slot": "title" }]
        }],
        "groups": [{ "name": "Editors", "members": ["rosa"] }],
        "folders": [{
            "name": "Shared",
            "grants": [{ "group": "Editors", "access": "write" }],
            "notes": [{
                "text": "Plan\n- Pack bag",
                "additions": [{ "author": "rosa", "text": "- Bring charger" }]
            }],
            "files": [{
                "kind": "todo_list",
                "fields": { "listName": "Errands" },
                "attachments": [],
                "rows": [{ "text": "Buy milk", "priority": "high", "dueOffsetDays": "2", "order": "1" }],
                "additions": [{
                    "author": "rosa",
                    "rows": [{ "text": "Pick up mail", "priority": "low", "dueOffsetDays": "4", "order": "2" }]
                }]
            }]
        }]
    })
    .to_string();
    pack_seed_assets_with_files(
        &seed_json,
        &[("tearleads/title.pdf", b"%PDF-1.7-VEHICLE-TITLE")],
    )
}

pub(super) fn setup_seed_server_with_children(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    actor: &LiveActor,
    children: &[(&str, &str, Option<&str>)],
) -> SeedSyncServer {
    let mut server = SeedSyncServer::new();
    let mut rng = HostRng::new(host);
    let root_fix = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, actor);
    server.register_container_from_batch(&projection_batch(ORG_ID, &[&root_fix]));
    for (cid, name, slot) in children {
        let _ = call_ok(
            host,
            state,
            "upsertContainer",
            &json!({
                "id": cid, "organizationId": ORG_ID, "parentId": ROOT_ID,
                "displayName": name, "systemSlot": slot,
                "effectiveAccessLevel": "admin", "serverCreatedAt": "2026-04-07T00:00:00.000Z",
            }),
        );
        let child_fix = build_container_fixture_impl(
            &mut rng,
            ORG_ID,
            cid,
            Some((ROOT_ID, &root_fix)),
            *slot,
            actor,
            None,
        );
        server.register_container_from_batch(&projection_batch(ORG_ID, &[&root_fix, &child_fix]));
    }
    server
}

fn seed_linked_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    signing_sk: &[u8],
) -> (String, String) {
    let seeded = call_ok(
        host,
        state,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
            "assets": linked_note_seed_assets(),
        }),
    );
    let dataset_sha = seeded["datasetSha256"].as_str().unwrap();
    let note_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "note/0").unwrap();
    let note_doc_id = derive_stable_document_id(&note_local);
    (note_local, note_doc_id)
}

#[test]
fn placement_intent_waits_for_local_document_promotion_even_when_target_folder_is_synced() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);

    let signing_sk = &actor.author.signer_secret_key;
    let target_id = seed_folder_id(signing_sk, ROOT_ID, "Target").unwrap();
    let mut server =
        setup_seed_server_with_children(&host, &mut state, &actor, &[(&target_id, "Target", None)]);

    let (_note_local, note_doc_id) = seed_linked_note(&host, &mut state, signing_sk);
    let intent = get_local_intent(
        &mut HostStoragePort::new(&host),
        LocalIntentLane::DocumentPlacement,
        &note_doc_id,
    )
    .unwrap()
    .expect("placement intent");
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);

    pump_until_idle(&host, &mut state, &mut server);
    let create_pos = server
        .events_order
        .iter()
        .position(|e| e == &format!("create_doc:{note_doc_id}"))
        .expect("note must be created");
    let link_pos = server
        .events_order
        .iter()
        .position(|e| e == &format!("link_doc:{note_doc_id}"))
        .expect("note must be linked");
    assert!(create_pos < link_pos, "{:?}", server.events_order);
}

#[test]
fn moving_seeded_linked_doc_to_trash_before_sync_cancels_queued_folder_link() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);

    let signing_sk = &actor.author.signer_secret_key;
    let target_id = seed_folder_id(signing_sk, ROOT_ID, "Target").unwrap();
    let trash_slot = derive_organization_trash_system_slot(ORG_ID);
    let trash_id = derive_system_container_id(ORG_ID, &trash_slot);
    let mut server = setup_seed_server_with_children(
        &host,
        &mut state,
        &actor,
        &[
            (&target_id, "Target", None),
            (&trash_id, "Trash", Some(trash_slot.as_str())),
        ],
    );

    let (note_local, note_doc_id) = seed_linked_note(&host, &mut state, signing_sk);

    // Move seeded note to Trash BEFORE its first upload.
    let moved = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({
            "localId": note_local,
            "targetContainerId": trash_id,
            "replaceLinkedContainers": true,
        }),
    );
    assert_eq!(moved["changed"], true);
    assert_eq!(moved["linkedContainerIds"], json!([trash_id]));
    assert!(
        get_local_intent(
            &mut HostStoragePort::new(&host),
            LocalIntentLane::DocumentPlacement,
            &note_doc_id,
        )
        .unwrap()
        .is_none(),
        "moving an unsynced seeded doc to Trash must cancel its queued folder link intent"
    );

    pump_until_idle(&host, &mut state, &mut server);
    assert!(server.created_docs.contains(&note_doc_id));
    assert!(
        server.linked_docs.is_empty(),
        "stale Target link must never replay after moving to Trash: {:?}",
        server.linked_docs
    );
    assert_eq!(
        server.docs[&note_doc_id].linked_containers,
        vec![trash_id.clone()]
    );
    assert_eq!(
        list_document_container_links(&mut HostStoragePort::new(&host), &note_doc_id).unwrap(),
        vec![trash_id]
    );
}

fn run_local_seed(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    signing_sk: &[u8],
    assets: &Value,
    apply_member_additions: bool,
) -> Value {
    call_ok(
        host,
        state,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
            "applyMemberAdditions": apply_member_additions,
            "assets": assets,
        }),
    )
}

#[test]
fn apply_member_additions_queues_initial_and_addition_deltas_and_drains_both_on_sync() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);
    let mut server = setup_seed_server_with_children(&host, &mut state, &actor, &[]);

    let signing_sk = &actor.author.signer_secret_key;
    let assets = additions_seed_assets();
    let seeded = run_local_seed(&host, &mut state, signing_sk, &assets, true);
    assert_eq!(seeded["noteAdditionsApplied"], 1);
    assert_eq!(seeded["fileAdditionsApplied"], 1);
    let dataset_sha = seeded["datasetSha256"].as_str().unwrap();
    let note_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "folder/0/note/0").unwrap();
    let todo_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "folder/0/file/0").unwrap();
    for local_id in [&note_local, &todo_local] {
        let queued =
            list_queued_history_updates(&mut HostStoragePort::new(&host), "documents", local_id)
                .unwrap();
        assert_eq!(
            queued.len(),
            2,
            "expected initial + addition updates queued for {local_id}"
        );
    }

    pump_until_idle(&host, &mut state, &mut server);
    let note_doc_id = derive_stable_document_id(&note_local);
    let todo_doc_id = derive_stable_document_id(&todo_local);
    assert!(server.created_docs.contains(&note_doc_id));
    assert!(server.created_docs.contains(&todo_doc_id));
    for doc_id in [&note_doc_id, &todo_doc_id] {
        assert!(
            server
                .accepted_sync_updates
                .iter()
                .any(|(did, _)| did == doc_id),
            "addition delta must sync after create for {doc_id}: {:?}",
            server.accepted_sync_updates
        );
    }
    for local_id in [&note_local, &todo_local] {
        assert!(
            list_queued_history_updates(&mut HostStoragePort::new(&host), "documents", local_id)
                .unwrap()
                .is_empty(),
            "all queued updates must drain for {local_id}"
        );
    }
    let verified = call_ok(
        &host,
        &mut state,
        "seedVerifyLocal",
        &json!({
            "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
            "expectMemberAdditions": true,
            "assets": assets,
        }),
    );
    assert_eq!(verified["verified"], true);
}

#[test]
fn member_additions_preserve_prior_uncompacted_local_edits() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);
    let mut server = setup_seed_server_with_children(&host, &mut state, &actor, &[]);

    let signing_sk = &actor.author.signer_secret_key;
    let assets = additions_seed_assets();
    let seeded = run_local_seed(&host, &mut state, signing_sk, &assets, false);
    let dataset_sha = seeded["datasetSha256"].as_str().unwrap();
    let note_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "folder/0/note/0").unwrap();

    // Edit note locally (uncompacted tail update) BEFORE applying member additions.
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": note_local,
            "documentKind": "note",
            "text": "Plan\n- Pack bag\n- User local edit",
            "runtimePeerSeed": crate::sync::tests_live_sync::RUNTIME_SEED,
        }),
    );
    let reseeded = run_local_seed(&host, &mut state, signing_sk, &assets, true);
    assert_eq!(reseeded["noteAdditionsApplied"], 1);

    let expected = "Plan\n- Pack bag\n- User local edit\n- Bring charger";
    assert_eq!(
        read_document_text(&super::reconcile_409::load_doc(&host, &note_local)),
        expected
    );
    let proj = get_document_projection(&mut HostStoragePort::new(&host), &note_local)
        .unwrap()
        .expect("projection");
    assert_eq!(proj.title, "Plan");

    pump_until_idle(&host, &mut state, &mut server);
    assert_eq!(
        list_queued_history_updates(&mut HostStoragePort::new(&host), "documents", &note_local)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        read_document_text(&super::reconcile_409::load_doc(&host, &note_local)),
        expected
    );
}

#[test]
fn moving_unsynced_two_link_seeded_doc_between_folders_updates_placement_without_refusal() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);

    let signing_sk = &actor.author.signer_secret_key;
    let target_id = seed_folder_id(signing_sk, ROOT_ID, "Target").unwrap();
    let other_id = seed_folder_id(signing_sk, ROOT_ID, "Other").unwrap();
    let mut server = setup_seed_server_with_children(
        &host,
        &mut state,
        &actor,
        &[(&target_id, "Target", None), (&other_id, "Other", None)],
    );

    let (note_local, note_doc_id) = seed_linked_note(&host, &mut state, signing_sk);
    let moved = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({
            "localId": note_local,
            "sourceContainerId": target_id,
            "targetContainerId": other_id,
        }),
    );
    assert_eq!(moved["changed"], true);

    pump_until_idle(&host, &mut state, &mut server);
    assert!(server.created_docs.contains(&note_doc_id));
    assert!(
        server.docs[&note_doc_id]
            .linked_containers
            .contains(&other_id),
        "moved link must target Other: {:?}",
        server.docs[&note_doc_id].linked_containers
    );
    assert!(
        !server.docs[&note_doc_id]
            .linked_containers
            .contains(&target_id),
        "old Target link must not replay: {:?}",
        server.docs[&note_doc_id].linked_containers
    );
}
