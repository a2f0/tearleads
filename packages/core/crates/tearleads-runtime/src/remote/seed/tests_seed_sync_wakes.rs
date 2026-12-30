//! Targeted wakeup tests for outbound attachments
//! (`finish_completed_document_sync` and manual `syncRequestCrawl { resetBackoff: true }`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};

use crate::host_bridge::HostStoragePort;
use crate::sync::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, setup_authed_engine};
use crate::sync::tests_live_sync_attach::seed_doc_with_pending_attachment;
use crate::sync::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};

use super::mock_server::SeedSyncServer;
use super::mock_server::docs::mock_doc_sync_response;
use super::pump_until_idle;

fn clear_queued_updates(host: &crate::test_host::NativeCallbackHost, local_id: &str) {
    let mut storage = HostStoragePort::new(host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "document_history_updates"
                    SET update_id = NULL,
                        partial_start_version_vector = NULL,
                        partial_end_version_vector = NULL
                    WHERE local_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })
        .unwrap();
}

#[test]
fn completed_document_sync_wakes_pending_attachments_unless_refused() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let _ = seed_doc_with_pending_attachment(
        &host,
        &mut state,
        "local-wake-1",
        b"wake-on-doc-sync-bytes",
        "blob-wake-1",
    );

    let s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r1, _, url1, _) = find_http_effect(&s1).expect("doc projection");
    assert!(url1.ends_with("/documents/writer-projections/query"));
    let s2 = deliver_http_json(&host, &mut state, r1, 200, &fixture.projection);
    let (r2, _, url2, body2) = find_http_effect(&s2).expect("doc sync");
    assert!(url2.ends_with(&format!("/documents/{DOC_ID}/sync")));
    let committed: Vec<String> = body2["outgoingUpdates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|u| u["id"].as_str().unwrap().to_owned())
        .collect();
    let s3_done = deliver_http_json(
        &host,
        &mut state,
        r2,
        200,
        &mock_doc_sync_response(DOC_ID, "0/1", "tracked", &committed),
    );
    let mut server = SeedSyncServer::new();
    server.register_doc_from_batch(&fixture.projection);
    let mut initial_effects = super::collect_http_effects(&s3_done);
    if initial_effects.is_empty() {
        let s3 = call_ok(&host, &mut state, "syncStep", &json!({}));
        initial_effects = super::collect_http_effects(&s3);
    }
    assert!(
        !initial_effects.is_empty(),
        "finish_completed_document_sync must wake AttachmentSync"
    );
    super::pump_from_effects(&host, &mut state, &mut server, initial_effects);
    assert_eq!(
        server.bound_attachments,
        vec![(DOC_ID.to_owned(), "slot-1".to_owned())]
    );
}

#[test]
fn completed_document_sync_skips_attachment_wake_when_refused() {
    use crate::sync::tests_live_sync_attach::refused::{LOCAL_ID, read_only_refused_device};

    let (host, mut state, fix) = read_only_refused_device("read");
    clear_queued_updates(&host, LOCAL_ID);
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestDocumentSync",
        &json!({ "localId": LOCAL_ID, "documentId": DOC_ID }),
    );
    let r_s1 = call_ok(&host, &mut state, "syncStep", &json!({}));
    let (r_id1, _, _, _) = find_http_effect(&r_s1).expect("refused doc projection");
    let r_s2 = deliver_http_json(&host, &mut state, r_id1, 200, &fix.projection);
    let (r_id2, _, _, _) = find_http_effect(&r_s2).expect("refused doc read-only pull");
    let r_done = deliver_http_json(
        &host,
        &mut state,
        r_id2,
        200,
        &mock_doc_sync_response(DOC_ID, "0/1", "tracked", &[]),
    );
    assert!(
        r_done["lastLaneErrors"].as_object().unwrap().is_empty(),
        "DocumentSync must finish cleanly as Synced: {r_done}"
    );
    assert!(
        tearleads_client::repos::documents::get_document(
            &mut HostStoragePort::new(&host),
            "documents",
            LOCAL_ID,
        )
        .unwrap()
        .unwrap()
        .sync_failure
        .is_write_access_denied(),
        "read-only doc with pending attachment must retain write_access_denied"
    );
    assert!(
        find_http_effect(&r_done).is_none(),
        "write_access_denied doc must not immediately wake outbound AttachmentSync: {r_done}"
    );
    let r_s3 = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert!(
        find_http_effect(&r_s3).is_none(),
        "write_access_denied doc must not wake outbound AttachmentSync: {r_s3}"
    );
}

#[test]
fn manual_sync_now_wakes_durable_pending_attachments() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let saved_sync = state.sync.take();
    let _ = seed_doc_with_pending_attachment(
        &host,
        &mut state,
        "local-manual-1",
        b"manual-sync-now-attachment",
        "blob-manual-1",
    );
    state.sync = saved_sync;
    clear_queued_updates(&host, "local-manual-1");

    assert!(find_http_effect(&call_ok(&host, &mut state, "syncStep", &json!({}))).is_none());

    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestCrawl",
        &json!({ "resetBackoff": true }),
    );
    let mut server = SeedSyncServer::new();
    server.register_doc_from_batch(&fixture.projection);
    pump_until_idle(&host, &mut state, &mut server);
    let st = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert_eq!(
        server.bound_attachments,
        vec![(DOC_ID.to_owned(), "slot-1".to_owned())],
        "status={st}"
    );
    let mut storage = HostStoragePort::new(&host);
    let remaining = storage
        .exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "document_pending_attachments" WHERE local_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text("local-manual-1".to_owned())],
        })
        .unwrap();
    assert_eq!(remaining.rows.len(), 0);
}

fn build_served_peer_target(
    rng: &mut crate::host_bridge::HostRng<'_, crate::test_host::NativeCallbackHost>,
    server: &mut SeedSyncServer,
    seed: u8,
    user_id: &str,
) -> tearleads_engine::sync::mutations::UserEncryptionTarget {
    use tearleads_core::hash::sha256_bytes;
    use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
    use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
    use tearleads_engine::auth::device_enrollment::{RootKeyMaterial, author_genesis_device_state};
    use tearleads_engine::blobs::PureRustBulkCrypto;
    use tearleads_engine::sync::hex_lower;
    use tearleads_engine::sync::mutations::UserEncryptionTarget;
    use zeroize::Zeroizing;

    let (verify_key, signing_key) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let (encap_key, decap_key) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
    let root = RootKeyMaterial {
        signing_public_key: verify_key.clone(),
        signing_secret_key: Zeroizing::new(signing_key),
        recovery_public_key: encap_key.clone(),
        recovery_secret_key: Zeroizing::new(decap_key),
    };
    let genesis = author_genesis_device_state(
        &PureRustBulkCrypto,
        rng,
        user_id,
        &root,
        None,
        None,
        "2026-04-07T00:00:00.000Z",
    )
    .unwrap();
    let enc_pk = decode_canonical_base64(
        genesis.bundle.bundle_json["link"]["userEncryptionPublicKey"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let pop = crate::sync::tests_http_slot_races::test_root_identity_pop(
        "https://api.example",
        user_id,
        &verify_key,
        &root.signing_secret_key,
        &encap_key,
    );
    let identity = json!({
        "userId": user_id,
        "signingPublicKey": encode_canonical_base64(&verify_key),
        "signingKeyFingerprint": hex_lower(&sha256_bytes(&verify_key)),
        "encapsulationPublicKey": encode_canonical_base64(&encap_key),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&encap_key)),
        "rootIdentityPop": pop,
    });
    let devices = json!({
        "head": {
            "userId": user_id, "version": 1, "stateHash": genesis.bundle.state_hash,
        },
        "links": [genesis.bundle.bundle_json["link"]],
    });
    server.users.insert(user_id.to_owned(), (identity, devices));
    UserEncryptionTarget {
        user_id: user_id.to_owned(),
        user_device_state_hash: genesis.bundle.state_hash,
        user_key_epoch: 1,
        public_key: enc_pk,
        key_fingerprint: genesis.bundle.head_state.user_encryption_key_fingerprint,
    }
}

fn setup_shared_root_and_target(
    host: &crate::test_host::NativeCallbackHost,
    state: &mut crate::session_state::WasmEngineState,
    actor: &crate::sync::tests_live_sync_fixtures::LiveActor,
    target_id: &str,
) -> SeedSyncServer {
    use crate::documents::tests_child_projection_fixtures::{
        Reader, build_shared_container_fixture, projection_batch,
    };
    use crate::host_bridge::HostRng;
    use crate::remote::tests_mutations::ROOT_ID;

    let _ = call_ok(
        host,
        state,
        "upsertContainer",
        &json!({
            "id": target_id, "organizationId": ORG_ID, "parentId": ROOT_ID,
            "displayName": "SharedTarget", "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:00.000Z",
        }),
    );
    // ROOT_ID grants Bob; SharedTarget child grants Carol (a reader not on ROOT_ID).
    let mut server = SeedSyncServer::new();
    let mut rng = HostRng::new(host);
    let bob_target = build_served_peer_target(
        &mut rng,
        &mut server,
        0x41,
        "00000000-0000-4000-8000-00000000b0b1",
    );
    let carol_target = build_served_peer_target(
        &mut rng,
        &mut server,
        0x42,
        "00000000-0000-4000-8000-00000000ca01",
    );
    let root_fix = build_shared_container_fixture(
        &mut rng,
        ORG_ID,
        ROOT_ID,
        None,
        None,
        &actor.author,
        &[Reader::Admin(&actor.target), Reader::Read(&bob_target)],
    );
    let target_fix = build_shared_container_fixture(
        &mut rng,
        ORG_ID,
        target_id,
        Some((ROOT_ID, &root_fix)),
        None,
        &actor.author,
        &[Reader::Admin(&actor.target), Reader::Read(&carol_target)],
    );
    server.register_container_from_batch(&projection_batch(ORG_ID, &[&root_fix]));
    server.register_container_from_batch(&projection_batch(ORG_ID, &[&root_fix, &target_fix]));
    server
}

fn read_typed_places(host: &crate::test_host::NativeCallbackHost, local_id: &str) -> Vec<String> {
    HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "document_typed_places" WHERE local_id = ?1 ORDER BY container_id"#
                .to_owned(),
            bindings: vec![SqlValue::Text(local_id.to_owned())],
        })
        .unwrap()
        .rows
        .into_iter()
        .filter_map(|r| match r.columns.get("container_id") {
            Some(SqlValue::Text(s)) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn seeded_docs_and_folder_links_sync_in_shared_workspace_without_consent_hold() {
    use crate::remote::seed::tests_seed_local::install_blob_key;
    use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
    use crate::sync::tests_live_sync::USER_ID;
    use tearleads_core::keying::base64::encode_canonical_base64;
    use tearleads_engine::seed::deterministic::{
        derive_stable_document_id, seed_folder_id, seed_local_id,
    };

    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);

    let signing_sk = &actor.author.signer_secret_key;
    let target_id = seed_folder_id(signing_sk, ROOT_ID, "SharedTarget").unwrap();
    let mut server = setup_shared_root_and_target(&host, &mut state, &actor, &target_id);

    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "notes": [
            { "id": "shared-note", "text": "Shared workspace note" },
            { "id": "root-only-note", "text": "Root-only shared workspace note" }
        ],
        "folders": [
            {
                "name": "SharedTarget",
                "linkedDocuments": ["shared-note"],
                "notes": [],
                "files": []
            },
            {
                "name": "NewSharedChild",
                "notes": [{ "text": "Child folder shared workspace note" }],
                "files": []
            }
        ]
    })
    .to_string();
    let assets = super::cases::pack_seed_assets_with_files(&seed_json, &[]);

    let seeded = call_ok(
        &host,
        &mut state,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
            "assets": assets,
        }),
    );
    let dataset_sha = seeded["datasetSha256"].as_str().unwrap();
    let note_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "note/0").unwrap();
    let root_only_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "note/1").unwrap();
    let child_folder_id = seed_folder_id(signing_sk, ROOT_ID, "NewSharedChild").unwrap();
    let child_note_local =
        seed_local_id(signing_sk, ROOT_ID, dataset_sha, "folder/1/note/0").unwrap();
    let note_doc_id = derive_stable_document_id(&note_local);
    let root_only_doc_id = derive_stable_document_id(&root_only_local);
    let child_note_doc_id = derive_stable_document_id(&child_note_local);

    let linked_places = read_typed_places(&host, &note_local);
    assert!(
        !linked_places.iter().any(String::is_empty)
            && linked_places.iter().any(|c| c == ROOT_ID)
            && linked_places.iter().any(|c| c == &target_id),
        "linked note typed places must include ROOT_ID and SharedTarget without sentinel: {linked_places:?}"
    );
    assert_eq!(
        read_typed_places(&host, &root_only_local),
        vec![ROOT_ID.to_owned()],
        "root-only seeded doc must record ROOT_ID (not Recovery sentinel)"
    );
    assert_eq!(
        read_typed_places(&host, &child_note_local),
        vec![child_folder_id.clone()],
        "child-folder seeded doc must record its folder (not Recovery sentinel)"
    );

    pump_until_idle(&host, &mut state, &mut server);
    assert!(
        server.created_containers.contains(&child_folder_id),
        "seeded child folder under shared root must create without consent hold"
    );
    assert!(
        server.created_docs.contains(&note_doc_id)
            && server.created_docs.contains(&root_only_doc_id)
            && server.created_docs.contains(&child_note_doc_id),
        "all shared-workspace seeded docs must create without stalling on signed-place consent"
    );
    assert!(
        server
            .linked_docs
            .contains(&(note_doc_id.clone(), target_id.clone())),
        "shared-target folder link must sync without stalling on signed-place consent"
    );
    let status = call_ok(&host, &mut state, "syncStatus", &json!({}));
    assert!(status["primaryAttention"].is_null(), "status={status}");
}

#[test]
fn cancelling_unsynced_folder_link_narrows_document_typed_places() {
    use crate::remote::seed::tests_seed_local::install_blob_key;
    use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
    use crate::sync::tests_live_sync::USER_ID;
    use tearleads_core::keying::base64::encode_canonical_base64;
    use tearleads_engine::seed::deterministic::{seed_folder_id, seed_local_id};

    let (host, mut state, actor) = setup_authed_engine(true);
    install_blob_key(&host, &mut state, true);
    upsert_root(&host, &mut state);

    let signing_sk = &actor.author.signer_secret_key;
    let target_id = seed_folder_id(signing_sk, ROOT_ID, "SharedTarget").unwrap();
    let _ = setup_shared_root_and_target(&host, &mut state, &actor, &target_id);

    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "notes": [{ "id": "shared-note", "text": "Shared workspace note" }],
        "folders": [{
            "name": "SharedTarget",
            "linkedDocuments": ["shared-note"],
            "notes": [],
            "files": []
        }]
    })
    .to_string();
    let seeded = call_ok(
        &host,
        &mut state,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(signing_sk),
            "assets": super::cases::pack_seed_assets_with_files(&seed_json, &[]),
        }),
    );
    let dataset_sha = seeded["datasetSha256"].as_str().unwrap();
    let note_local = seed_local_id(signing_sk, ROOT_ID, dataset_sha, "note/0").unwrap();
    let before = read_typed_places(&host, &note_local);
    assert!(
        before.iter().any(|c| c == &target_id),
        "linked folder must be recorded before cancel: {before:?}"
    );

    // Pure-cancel the unsynced placement intent (`relinkDocument` with empty targets).
    let cancelled = call_ok(
        &host,
        &mut state,
        "relinkDocument",
        &json!({ "localId": note_local }),
    );
    assert_eq!(cancelled["changed"], true, "{cancelled}");
    assert_eq!(
        read_typed_places(&host, &note_local),
        vec![ROOT_ID.to_owned()],
        "cancelling unsynced folder link must narrow document_typed_places back to primary folder"
    );
}
