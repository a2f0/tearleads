//! End-to-end runtime test proving `seedLocalContinuity` on an authenticated
//! workspace syncs folders, Trash, documents, attachments (including merged
//! pre-existing `"You"` self-contact photos), multi-folder links, and
//! `primaryDocumentId` to idle with zero `404` / `/purge` errors.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::intents::{LocalIntentSyncStatus, list_all_local_intents};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::seed::deterministic::{
    derive_contacts_system_slot_v1, derive_stable_document_id, seed_folder_id, seed_local_id,
    seed_system_container_id,
};
use tearleads_engine::sync::hex_lower;

#[path = "tests_seed_sync_cases.rs"]
mod cases;
#[path = "tests_seed_sync_server.rs"]
pub(crate) mod mock_server;
#[path = "tests_seed_sync_409.rs"]
mod reconcile_409;
#[path = "tests_seed_sync_409_additions.rs"]
mod reconcile_409_additions;
#[path = "tests_seed_sync_409_attachments.rs"]
mod reconcile_409_attachments;
#[path = "tests_seed_sync_409_extra.rs"]
mod reconcile_409_extra;
#[path = "tests_seed_sync_409_owner.rs"]
mod reconcile_409_owner;
#[path = "tests_seed_sync_wakes.rs"]
mod wakes;

use self::mock_server::SeedSyncServer;
use crate::auth::tests_remote_auth_parse::sample_open_root_identity;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::seed::tests_seed_local::install_blob_key;
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{
    build_doc_projection_for_container, call_ok, deliver_http_json, find_http_effect,
};
use crate::test_host::NativeCallbackHost;

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    hex_lower(&sha256_bytes(bytes))
}

fn showcase_seed_assets_with_owner() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "owner": {
            "id": "maya-reyes",
            "avatar": { "file": "maya.png", "mimeType": "image/png" },
            "photos": [{ "file": "maya-extra.jpg", "mimeType": "image/jpeg" }],
            "fields": { "firstName": "Maya", "lastName": "Reyes", "email": "maya@reyes.example" }
        },
        "contacts": [
            { "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } }
        ],
        "files": [
            {
                "id": "car-title",
                "kind": "vehicle",
                "fields": { "make": "Honda", "model": "CR-V", "year": "2024" },
                "attachments": [
                    { "file": "title.pdf", "mimeType": "application/pdf", "slot": "title" }
                ]
            }
        ],
        "groups": [],
        "trash": {
            "notes": [{ "text": "Old Draft\nDiscard me." }]
        },
        "folders": [
            {
                "name": "Family",
                "icon": "theme:users",
                "notes": [{ "text": "Emergency Plan\nKeep flashlight charged." }],
                "files": [],
                "folders": [
                    {
                        "name": "Mom",
                        "icon": "theme:user",
                        "linkedDocuments": ["rosa"],
                        "primaryDocument": "rosa",
                        "notes": [],
                        "files": []
                    }
                ]
            }
        ]
    })
    .to_string();
    let maya = [0x89, b'P', b'N', b'G', 1, 2, 3, 4];
    let extra = [0xFF, 0xD8, 0xFF, 0xE0, 5, 6, 7, 8];
    cases::pack_seed_assets_with_files(
        &seed_json,
        &[
            ("tearleads/maya.png", &maya),
            ("tearleads/maya-extra.jpg", &extra),
            ("tearleads/title.pdf", b"%PDF-1.7-VEHICLE-TITLE"),
        ],
    )
}

pub(super) fn collect_http_effects(step: &Value) -> Vec<(u64, String, String, Value)> {
    step["effects"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| find_http_effect(&json!({ "effects": [e] })))
        .collect()
}

pub(super) fn pump_from_effects(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut SeedSyncServer,
    mut queue: Vec<(u64, String, String, Value)>,
) {
    let mut idle_steps = 0;
    for _ in 0..400 {
        if queue.is_empty() {
            let step = call_ok(host, state, "syncStep", &json!({}));
            queue.extend(collect_http_effects(&step));
            if queue.is_empty() {
                idle_steps += 1;
                if idle_steps >= 2 {
                    return;
                }
                continue;
            }
            idle_steps = 0;
        }
        let (rid, method, url, body) = queue.remove(0);
        let (status, headers, resp) = server.handle(&method, &url, &body);
        let next = if headers.is_empty() {
            deliver_http_json(host, state, rid, status, &resp)
        } else {
            let hdrs: Vec<Value> = headers
                .into_iter()
                .map(|(n, v)| json!({ "name": n, "value": v }))
                .collect();
            call_ok(
                host,
                state,
                "syncDeliverHttpResponse",
                &json!({
                    "requestId": rid,
                    "status": status,
                    "headers": hdrs,
                    "bodyBase64": "",
                }),
            )
        };
        queue.extend(collect_http_effects(&next));
    }
    assert_eq!(queue.len(), 0, "sync did not reach idle within 400 turns");
    assert!(idle_steps >= 2, "sync did not reach idle within 400 turns");
}

pub(super) fn pump_until_idle(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    server: &mut SeedSyncServer,
) {
    pump_from_effects(host, state, server, Vec::new());
}

fn seed_bootstrapped_synced_you_contact(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    contacts_id: &str,
) -> String {
    let doc_id = derive_stable_document_id(local_id);
    let saved_sync = state.sync.take();
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": local_id, "documentId": doc_id, "containerId": contacts_id,
            "organizationId": ORG_ID, "documentKind": "contact",
            "runtimePeerSeed": RUNTIME_SEED,
            "fields": { "firstName": "You", "isSelf": "1", "userId": USER_ID },
        }),
    );
    state.sync = saved_sync;
    let mut storage = HostStoragePort::new(host);
    for sql in [
        r#"UPDATE "documents"
           SET access_state_hash = 'mh-you', last_commit_lsn = '0/1',
               committed_version = snapshot_end_version,
               pending_base_version = snapshot_end_version
           WHERE local_id = ?1"#,
        r#"UPDATE "document_history_updates"
           SET update_id = NULL, partial_start_version_vector = NULL,
               partial_end_version_vector = NULL
           WHERE local_id = ?1"#,
    ] {
        let _ = storage
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: vec![SqlValue::Text(local_id.to_owned())],
            })
            .unwrap();
    }
    replace_document_container_links(
        &mut storage,
        &doc_id,
        &[contacts_id],
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap();
    doc_id
}

fn assert_no_pending_writes_remain(host: &NativeCallbackHost) {
    let mut storage = HostStoragePort::new(host);
    let unsynced_intents: Vec<_> = list_all_local_intents(&mut storage, 100)
        .unwrap()
        .into_iter()
        .filter(|i| i.sync_status != LocalIntentSyncStatus::Synced)
        .collect();
    assert!(
        unsynced_intents.is_empty(),
        "unsynced intents: {unsynced_intents:?}"
    );
    let queued_rows = storage
        .exec(&SqlQuery {
            sql: r#"SELECT local_id FROM "document_history_updates" WHERE update_id IS NOT NULL"#
                .to_owned(),
            bindings: vec![],
        })
        .unwrap();
    assert!(
        queued_rows.rows.is_empty(),
        "queued updates remained: {:?}",
        queued_rows.rows
    );
    let pending_att_rows = storage
        .exec(&SqlQuery {
            sql: r#"SELECT local_id, slot_id FROM "document_pending_attachments""#.to_owned(),
            bindings: vec![],
        })
        .unwrap();
    assert!(
        pending_att_rows.rows.is_empty(),
        "pending attachments remained: {:?}",
        pending_att_rows.rows
    );
}

fn setup_server_with_contacts_and_self_contact(
    host: &NativeCallbackHost,
    actor: &crate::sync::tests_live_sync_fixtures::LiveActor,
    contacts_id: &str,
    contacts_slot: &str,
    self_doc_id: &str,
) -> SeedSyncServer {
    let mut server = SeedSyncServer::new();
    let mut rng = HostRng::new(host);
    let root_fix = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, actor);
    let contacts_fix = build_container_fixture_impl(
        &mut rng,
        ORG_ID,
        contacts_id,
        Some((ROOT_ID, &root_fix)),
        Some(contacts_slot),
        actor,
        None,
    );
    let self_doc_fix = build_doc_projection_for_container(
        &mut rng,
        ORG_ID,
        contacts_id,
        &contacts_fix,
        Some(&root_fix),
        self_doc_id,
        actor,
    );
    server.register_container_from_batch(&projection_batch(ORG_ID, &[&root_fix]));
    server.register_container_from_batch(&projection_batch(ORG_ID, &[&root_fix, &contacts_fix]));
    server.register_doc_from_batch(&self_doc_fix.projection);
    server
}

#[test]
fn seed_local_continuity_end_to_end_syncs_all_objects_and_attachments_without_404() {
    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);

    let signing_sk = &actor.author.signer_secret_key;
    let contacts_slot = derive_contacts_system_slot_v1(signing_sk).unwrap();
    let contacts_id = seed_system_container_id(signing_sk, ROOT_ID, "contacts").unwrap();
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": contacts_id, "organizationId": ORG_ID, "parentId": ROOT_ID,
            "systemSlot": contacts_slot, "displayName": "Contacts",
            "effectiveAccessLevel": "admin", "serverCreatedAt": "2026-04-07T00:00:00.000Z",
        }),
    );
    let open_id = sample_open_root_identity();
    let self_local = format!("self_contact_v1_{}", open_id.signing_fingerprint());
    state.open_root_identity = Some(open_id);
    let self_doc_id =
        seed_bootstrapped_synced_you_contact(&host, &mut state, &self_local, &contacts_id);
    let mut server = setup_server_with_contacts_and_self_contact(
        &host,
        &actor,
        &contacts_id,
        &contacts_slot,
        &self_doc_id,
    );

    let signing_sk_b64 = encode_canonical_base64(signing_sk);
    let assets = showcase_seed_assets_with_owner();
    let verify_params = json!({
        "rootId": ROOT_ID, "writerUserId": USER_ID,
        "signingPrivateKeyBase64": signing_sk_b64, "assets": assets,
    });
    let seeded = call_ok(
        &host,
        &mut state,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": signing_sk_b64, "assets": assets,
        }),
    );
    assert_eq!(seeded["foldersCreated"], 2);
    assert_eq!(seeded["documentsCreated"], 4);
    assert_eq!(seeded["documentsSkippedExisting"], 1);
    assert_eq!(
        call_ok(&host, &mut state, "seedVerifyLocal", &verify_params)["verified"],
        true
    );

    pump_until_idle(&host, &mut state, &mut server);
    assert!(server.purge_probes.is_empty(), "must never probe /purge");
    let status = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert!(status["primaryAttention"].is_null(), "{status}");

    let family_id = seed_folder_id(signing_sk, ROOT_ID, "Family").unwrap();
    let mom_id = seed_folder_id(signing_sk, &family_id, "Mom").unwrap();
    assert!(server.created_containers.contains(&family_id));
    assert!(server.created_containers.contains(&mom_id));
    assert!(server.created_containers.len() >= 3);

    let dataset_sha = seeded["datasetSha256"].as_str().unwrap();
    let rosa_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "contact/0").unwrap();
    let rosa_doc_id = derive_stable_document_id(&rosa_local);
    let pos = |label: &str| server.events_order.iter().position(|e| e == label);
    let create_pos = pos(&format!("create_doc:{rosa_doc_id}")).expect("rosa created");
    let link_pos = pos(&format!("link_doc:{rosa_doc_id}")).expect("rosa linked");
    assert!(create_pos < link_pos, "{:?}", server.events_order);
    assert!(server.linked_docs.contains(&(rosa_doc_id, mom_id)));
    assert_eq!(server.bound_attachments.len(), 3);
    assert_eq!(
        server
            .bound_attachments
            .iter()
            .filter(|(did, _)| did == &self_doc_id)
            .count(),
        2
    );
    assert_no_pending_writes_remain(&host);

    let note_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "folder/0/note/0").unwrap();
    let note_doc_id = derive_stable_document_id(&note_local);
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": note_local, "documentId": note_doc_id }),
    );
    pump_until_idle(&host, &mut state, &mut server);
    assert_eq!(server.purge_probes.len(), 0);
    assert_eq!(
        call_ok(&host, &mut state, "seedVerifyLocal", &verify_params)["verified"],
        true
    );
}

impl SeedSyncServer {
    pub(crate) fn handle_lanes_and_auth(
        &self,
        method: &str,
        url: &str,
        path: &str,
        body: &Value,
    ) -> Option<mock_server::HttpReply> {
        if method == "POST"
            && (path == "/containers/parent-lanes/query" || path == "/containers/documents/query")
        {
            let results: Vec<Value> = body["lanes"]
                .as_array()
                .unwrap()
                .iter()
                .map(|lane| {
                    json!({
                        "laneId": lane["laneId"],
                        "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null }
                    })
                })
                .collect();
            return Some((200, vec![], json!({ "results": results })));
        }
        if path.contains("/organization-memberships") {
            return Some((
                200,
                vec![],
                json!({ "memberships": [], "revision": "rev-0" }),
            ));
        }
        if path.ends_with("/auth/ws-ticket") {
            return Some((200, vec![], json!({ "ticket": "ws-seed-1" })));
        }
        if method == "GET"
            && let Some(uid) = path.strip_prefix("/auth/user-identity/")
            && let Some((identity, _)) = self.users.get(uid)
        {
            return Some((200, vec![], identity.clone()));
        }
        if method == "GET"
            && let Some(uid) = path.strip_prefix("/auth/device-states/")
            && let Some((_, devices)) = self.users.get(uid)
        {
            let mut resp = devices.clone();
            if url.contains("afterVersion=1") {
                resp["links"] = json!([]);
            }
            return Some((200, vec![], resp));
        }
        None
    }
}
