//! End-to-end runtime tests for `seedLocalContinuity` placement ordering,
//! pre-upload move/Trash cancellation of seeded folder links, and
//! `applyMemberAdditions` queued delta draining.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::documents::list_document_container_links;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::auth::derive_system_container_id;
use tearleads_engine::crdt::document_shape::{list_document_rows, read_document_text};
use tearleads_engine::seed::deterministic::{
    derive_organization_trash_system_slot, derive_stable_document_id, seed_folder_id, seed_local_id,
};
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::host_bridge::{HostRng, HostStoragePort};
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::tests_live_sync::{ORG_ID, USER_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{LiveActor, call_ok};
use crate::tests_mutations::{ROOT_ID, upsert_root};
use crate::tests_seed_local::install_blob_key;

use super::mock_server::SeedSyncServer;
use super::{pump_until_idle, sha256_hex};

fn pack_seed_assets(seed_json: &str) -> Value {
    let expectations = r#"{"schemaVersion":10}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": sha256_hex(seed_json.as_bytes()) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": sha256_hex(expectations.as_bytes()) }
        ]
    })
    .to_string();
    json!({
        "manifest.json": encode_canonical_base64(manifest.as_bytes()),
        "tearleads/seed.json": encode_canonical_base64(seed_json.as_bytes()),
        "tearleads/expectations.json": encode_canonical_base64(expectations.as_bytes()),
    })
}

fn linked_note_seed_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "notes": [{ "id": "shared-note", "text": "Promote before link" }],
        "folders": [{ "name": "Target", "linkedDocuments": ["shared-note"], "notes": [], "files": [] }]
    })
    .to_string();
    pack_seed_assets(&seed_json)
}

fn additions_seed_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [{
            "id": "rosa",
            "fields": { "firstName": "Rosa", "lastName": "Diaz" },
            "rows": [{ "recordType": "email", "label": "Home", "value": "rosa@example.test" }]
        }],
        "notes": [{ "text": "Standalone note\nKeep synced." }],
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
    pack_seed_assets(&seed_json)
}

fn setup_seed_server_with_children(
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

#[test]
fn placement_intent_waits_for_local_document_promotion_even_when_target_folder_is_synced() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);

    let signing_sk = &actor.author.signer_secret_key;
    let target_id = seed_folder_id(signing_sk, ROOT_ID, "Target").unwrap();
    let mut server =
        setup_seed_server_with_children(&host, &mut state, &actor, &[(&target_id, "Target", None)]);

    let seeded = call_ok(
        &host,
        &mut state,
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

    let seeded = call_ok(
        &host,
        &mut state,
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

#[test]
fn apply_member_additions_queues_initial_and_addition_deltas_and_drains_both_on_sync() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);
    let mut server = setup_seed_server_with_children(&host, &mut state, &actor, &[]);

    let signing_sk = &actor.author.signer_secret_key;
    let assets = additions_seed_assets();
    let seeded = call_ok(
        &host,
        &mut state,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
            "applyMemberAdditions": true,
            "assets": assets,
        }),
    );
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

fn setup_second_device_for_same_actor(
    actor: &LiveActor,
    advance_ms: u64,
    rng_start: u64,
) -> (NativeCallbackHost, WasmEngineState) {
    let host = NativeCallbackHost::open_memory().unwrap();
    host.advance_ms(advance_ms);
    host.start_rng_at(rng_start);
    let mut state = crate::tests_live_sync::start_authed_engine(&host, actor, true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);
    (host, state)
}

fn assert_device_docs_converged_without_duplication(
    host_a: &NativeCallbackHost,
    host_b: &NativeCallbackHost,
    signing_sk: &[u8],
    dataset_sha: &str,
) {
    for (doc_key, expected_text, expected_rows) in [
        ("note/0", Some("Standalone note\nKeep synced."), 0_usize),
        (
            "folder/0/note/0",
            Some("Plan\n- Pack bag\n- Bring charger"),
            0,
        ),
        ("folder/0/file/0", None, 2),
        ("contact/0", None, 1),
    ] {
        let local_id = seed_local_id(signing_sk, ROOT_ID, dataset_sha, doc_key).unwrap();
        let doc_a = reconstruct_document_from_storage(
            &mut HostStoragePort::new(host_a),
            "documents",
            &local_id,
            1,
        )
        .unwrap()
        .doc;
        let doc_b = reconstruct_document_from_storage(
            &mut HostStoragePort::new(host_b),
            "documents",
            &local_id,
            2,
        )
        .unwrap()
        .doc;
        if let Some(text) = expected_text {
            assert_eq!(read_document_text(&doc_a), text, "dev_a {doc_key}");
            assert_eq!(read_document_text(&doc_b), text, "dev_b {doc_key}");
        }
        let rows_a = list_document_rows(&doc_a);
        let rows_b = list_document_rows(&doc_b);
        assert_eq!(rows_a.len(), expected_rows, "dev_a rows {doc_key}");
        assert_eq!(rows_b.len(), expected_rows, "dev_b rows {doc_key}");
        let ids_a: std::collections::BTreeSet<_> = rows_a.iter().map(|r| r.id.as_str()).collect();
        let ids_b: std::collections::BTreeSet<_> = rows_b.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(
            ids_a.len(),
            expected_rows,
            "duplicate row ids dev_a {doc_key}"
        );
        assert_eq!(ids_a, ids_b, "row id mismatch {doc_key}");
    }
    for (label, host) in [("dev_a", host_a), ("dev_b", host_b)] {
        let voids = HostStoragePort::new(host)
            .exec(&SqlQuery {
                sql: r#"SELECT 1 FROM "document_void_updates""#.to_owned(),
                bindings: vec![],
            })
            .unwrap();
        assert!(voids.rows.is_empty(), "{label} recorded void updates");
    }
}

#[test]
fn two_devices_seeding_same_workspace_with_different_clocks_converge_via_409_without_duplication() {
    let (host_a, mut state_a, actor) = setup_authed_engine(true);
    install_blob_key(&host_a, &mut state_a, true);
    upsert_root(&host_a, &mut state_a);

    // Device B runs one day later with an independent RNG sequence.
    let (host_b, mut state_b) = setup_second_device_for_same_actor(&actor, 86_400_000, 99);
    let mut server = setup_seed_server_with_children(&host_a, &mut state_a, &actor, &[]);

    let signing_sk = &actor.author.signer_secret_key;
    let assets = additions_seed_assets();
    let seed_params = |ref_date: &str| {
        json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
            "referenceDate": ref_date, "applyMemberAdditions": true, "assets": assets,
        })
    };
    let seeded_a = call_ok(
        &host_a,
        &mut state_a,
        "seedLocalContinuity",
        &seed_params("2026-04-01"),
    );
    let _ = call_ok(
        &host_b,
        &mut state_b,
        "seedLocalContinuity",
        &seed_params("2026-04-02"),
    );

    // Device A syncs first (201 Created), then Device B syncs (409 -> adopt -> seedTag dedupe).
    pump_until_idle(&host_a, &mut state_a, &mut server);
    pump_until_idle(&host_b, &mut state_b, &mut server);
    assert!(
        server.doc_create_conflicts.len() >= 4,
        "expected 409 conflicts on Device B for all 4 docs, got {:?}",
        server.doc_create_conflicts
    );
    assert_eq!(server.purge_probes.len(), 0);
    assert!(call_ok(&host_a, &mut state_a, "syncStatus", &json!({}))["primaryAttention"].is_null());
    let st_b = call_ok(&host_b, &mut state_b, "syncStatus", &json!({}));
    assert!(st_b["primaryAttention"].is_null(), "host_b status={st_b}");

    let dataset_sha = seeded_a["datasetSha256"].as_str().unwrap();
    assert_device_docs_converged_without_duplication(&host_a, &host_b, signing_sk, dataset_sha);
    let verify_params = json!({
        "rootId": ROOT_ID, "writerUserId": USER_ID,
        "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
        "expectMemberAdditions": true, "assets": assets,
    });
    assert_eq!(
        call_ok(&host_a, &mut state_a, "seedVerifyLocal", &verify_params)["verified"],
        true
    );
    assert_eq!(
        call_ok(&host_b, &mut state_b, "seedVerifyLocal", &verify_params)["verified"],
        true
    );
}
