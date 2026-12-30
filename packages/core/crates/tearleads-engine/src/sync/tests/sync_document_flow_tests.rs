#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::documents::list_document_projections_in_container;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
    list_history_tail_updates, list_queued_history_updates,
};
use tearleads_client::repos::verdicts::get_document_sync_progress;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use super::sync_document_voids_tests::{make_doc_auths, make_writer_keys};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::materializer::DocumentMaterializationInput;
use crate::sync::crypto_records::compute_content_record_nonce_domain_hash;
use crate::sync::device_chain::EpochSecretMap;
use crate::sync::document_pull::{
    ApplyPulledPageInput, DocumentPullBatchResult, DocumentPullItemFailure,
    judge_and_apply_pulled_document_page, pull_document_page, query_document_pulls,
    read_sendable_processed_cursor,
};
use crate::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates,
};
use crate::sync::document_sync_wire::{DocumentPullFrontier, parse_document_sync_response};
use crate::sync::document_write::{
    DocumentCreatePlanExpectation, WriteHeaderSignInput, create_document_on_server,
    sign_write_header,
};
use crate::sync::hex_lower;
use crate::sync::projections_logs::RecoveredDocumentDeks;
use crate::sync::tail_settlement::{
    TailCompactionOutcome, compact_deferred_tail_cas, reconstruct_document_from_storage,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

// Live TypeScript KAT captured from `@tearleads/crypto` `computeContentRecordNonceDomainHash`.
const TS_NONCE_DOMAIN_HASH: &str =
    "c1ddc52045fbd3e4f6cc55993913d8d7b1eebe893b8a912bacd4343a33312a29";

#[test]
fn write_header_signing_matches_ts_kat_and_create_ack_seeds_progress() {
    let mut rng = TestRng(11);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x61_u8; 32]).unwrap();
    let nonce_hash = compute_content_record_nonce_domain_hash(
        1,
        "org-kat-1",
        "document",
        "doc-kat-1",
        3,
        "11111111-1111-4111-8111-111111111111",
    )
    .unwrap();
    assert_eq!(nonce_hash, TS_NONCE_DOMAIN_HASH);

    let signed = sign_write_header(
        &mut rng,
        &WriteHeaderSignInput {
            organization_id: "org-kat-1",
            object_kind: "document",
            object_id: "doc-kat-1",
            access_manifest_hash: &"3".repeat(64),
            content_key_epoch: 3,
            target_hash: &"5".repeat(64),
            content_record_id: "11111111-1111-4111-8111-111111111111",
            nonce_domain_hash: &nonce_hash,
            metadata_hash: &"6".repeat(64),
            ciphertext_hash: &"2".repeat(64),
            dependency_manifest_hashes: &["1".repeat(64)],
            writer_user_id: "user-kat-1",
            writer_device_id: "dev-kat-1",
            writer_public_key: &pub_k,
            signed_at: "2026-04-01T00:00:00.000Z",
        },
        &priv_k,
    )
    .unwrap();
    assert_eq!(signed.header_hash.len(), 64);

    let dir = TempTestDir::new("doc-create-ack");
    let mut db = open_chacha_db(&dir, "create.db", 0x51);
    let clock = FixedClock(1_765_000_000_000);
    let good_ack = json!({
        "id": "doc-new-1",
        "bundleDigest": "a".repeat(64),
        "contentKeyEpoch": 1,
        "eventHash": "b".repeat(64),
        "manifestHash": "c".repeat(64),
        "targetHash": "d".repeat(64),
        "createdAt": "2026-04-01T00:00:00Z",
        "initialSync": {
            "acceptedOutgoingUpdateIds": ["11111111-1111-4111-8111-111111111111"],
            "commitLsn": "0/16B3748",
        },
    });
    let tampered_ack = json!({
        "id": "doc-new-2", "bundleDigest": "a".repeat(64), "contentKeyEpoch": 1,
        "eventHash": "b".repeat(64), "manifestHash": "e".repeat(64),
        "targetHash": "d".repeat(64), "createdAt": "2026-04-01T00:00:00Z",
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &good_ack),
        json_resp(200, &tampered_ack),
    ]);
    let mut client = authed_client(&mut http, &clock);

    let exp_ok = DocumentCreatePlanExpectation {
        expected_document_id: "doc-new-1",
        expected_content_key_epoch: 1,
        expected_bundle_digest: &"a".repeat(64),
        expected_event_hash: &"b".repeat(64),
        expected_manifest_hash: &"c".repeat(64),
        expected_target_hash: &"d".repeat(64),
        expected_seed_update_id: Some("11111111-1111-4111-8111-111111111111"),
    };
    let ack = create_document_on_server(
        &mut db,
        &mut client,
        &json!({ "documentId": "doc-new-1" }),
        &exp_ok,
        Some(("notes", "loc-new-1", "vv-seed")),
    )
    .unwrap();
    assert_eq!(ack.id, "doc-new-1");
    let prog = get_document_sync_progress(&mut db, "notes", "loc-new-1")
        .unwrap()
        .unwrap();
    assert_eq!(
        prog.through_update_id.as_deref(),
        Some("11111111-1111-4111-8111-111111111111")
    );
    let exp_bad = DocumentCreatePlanExpectation {
        expected_document_id: "doc-new-2",
        expected_seed_update_id: None,
        ..exp_ok
    };
    assert!(create_document_on_server(&mut db, &mut client, &json!({}), &exp_bad, None).is_err());
}

fn push_from_device_a(
    db_a: &mut tearleads_sqlite::NativeSqliteConnection,
    dek: &[u8; 32],
    pub_a: &[u8],
    priv_a: &[u8],
    uid: &str,
) -> Value {
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(19);
    let clock = FixedClock(1_765_000_000_000);
    let doc_a = create_document_with_peer_id(101).unwrap();
    initialize_document_kind(&doc_a, "note").unwrap();
    set_document_text(&doc_a, "Hello from Device A!").unwrap();
    let upd_bytes = export_updates_since(&doc_a, None).unwrap();
    let vv_a = encode_version_vector(&doc_a);
    append_history_updates(
        db_a,
        &[DocumentHistoryUpdate {
            id: "hist-a-1".to_owned(),
            app_kind: "notes".to_owned(),
            local_id: "loc-a".to_owned(),
            update_data: encode_base64(&upd_bytes),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: uid.to_owned(),
                partial: Some(PartialVersionRange {
                    start_version_vector: String::new(),
                    end_version_vector: vv_a,
                }),
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    let push_ack = json!({
        "documentId": "doc-shared-1",
        "acceptedOutgoingUpdateIds": [uid],
        "commitLsn": "0/16B3748",
        "commitLsnMode": "tracked",
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false, "nextCursor": Value::Null,
            "throughUpdateCount": 0, "throughUpdateId": Value::Null,
        },
        "updates": [],
    });
    let mut http_a = ScriptedHttp::new(vec![json_resp(200, &push_ack)]);
    let mut client_a = authed_client(&mut http_a, &clock);
    let frontier = DocumentPullFrontier {
        document_id: "doc-shared-1".to_owned(),
        content_key_epoch: 1,
        expected_link_set_manifest_hash: "3".repeat(64),
        expected_target_hash: "5".repeat(64),
        local_version_vector: None,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let push_out = push_queued_document_updates(
        db_a,
        &mut client_a,
        &crypto,
        &mut rng,
        &DocumentPushRequest {
            app_kind: "notes",
            local_id: "loc-a",
            organization_id: "org-1",
            frontier: &frontier,
            current_dek: Zeroizing::new(*dek),
            authorizing_container_path_refs: &json!([]),
            dependency_manifest_hashes: &["1".repeat(64)],
            writer_user_id: "alice",
            writer_device_id: "dev-a",
            writer_public_key: pub_a,
            writer_secret_key: Zeroizing::new(priv_a.to_vec()),
            content_key_bundle: None,
            peer_signer_keys: None,
            rekey_only_pass_count: 0,
            now_iso: "2026-04-01T00:00:01.000Z",
        },
    )
    .unwrap();
    assert!(matches!(
        push_out,
        DocumentPushOutcome::Synced {
            settled_count: 1,
            ..
        }
    ));
    assert_eq!(
        list_queued_history_updates(db_a, "notes", "loc-a")
            .unwrap()
            .len(),
        0
    );
    let sent_body: Value = serde_json::from_slice(&http_a.seen[0].body).unwrap();
    sent_body["outgoingUpdates"][0].clone()
}

#[test]
fn two_device_push_pull_materialize_and_compaction_preserve_queued_rows() {
    let dir = TempTestDir::new("two-device-flow");
    let mut db_a = open_chacha_db(&dir, "device-a.db", 0x52);
    let mut db_b = open_chacha_db(&dir, "device-b.db", 0x53);
    let crypto = PureRustBulkCrypto;
    let (pub_a, priv_a) = ml_dsa87_keygen(&[0x62_u8; 32]).unwrap();
    let dek = [0x77_u8; 32];
    let uid = "22222222-2222-4222-8222-222222222222";

    let out_upd = push_from_device_a(&mut db_a, &dek, &pub_a, &priv_a, uid);
    let server_pull_json = json!({
        "documentId": "doc-shared-1",
        "acceptedOutgoingUpdateIds": [],
        "commitLsn": "0/16B3748",
        "commitLsnMode": "tracked",
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false, "nextCursor": Value::Null,
            "throughUpdateCount": 1, "throughUpdateId": uid,
        },
        "updates": [{
            "id": out_upd["id"],
            "documentId": "doc-shared-1",
            "accessEpoch": 1,
            "authorFingerprint": hex_lower(&sha256_bytes(&pub_a)),
            "createdAt": "2026-04-01T00:00:01Z",
            "dependencyVersionVector": out_upd["dependencyVersionVector"],
            "partialStartVersionVector": out_upd["partialStartVersionVector"],
            "partialEndVersionVector": out_upd["partialEndVersionVector"],
            "plaintextHash": out_upd["plaintextHash"],
            "encryptedData": out_upd["encryptedData"],
            "writeHeader": out_upd["writeHeader"],
        }],
    });
    let parsed_pull = parse_document_sync_response(&server_pull_json, "doc-shared-1", 1).unwrap();
    let mut deks_map = EpochSecretMap::new();
    deks_map.insert(1, Zeroizing::new(dek));
    let deks = RecoveredDocumentDeks { by_epoch: deks_map };
    let writer_keys = make_writer_keys("alice", "dev-a", pub_a);
    let doc_auths = make_doc_auths("doc-shared-1", "org-1", "alice", "write");
    let proj_meta = DocumentMaterializationInput {
        local_id: "loc-b",
        document_id: Some("doc-shared-1"),
        container_id: Some("ctr-1"),
        organization_id: Some("org-1"),
        icon: None,
        updated_at: "2026-04-01T00:00:02Z",
    };

    let applied = judge_and_apply_pulled_document_page(
        &mut db_b,
        &crypto,
        &parsed_pull,
        &ApplyPulledPageInput {
            app_kind: "notes",
            local_id: "loc-b",
            organization_id: "org-1",
            own_peer_id: 202,
            deks: &deks,
            writer_public_keys: &writer_keys,
            document_authorizations: &doc_auths,
            is_first_page: true,
            sent_processed_cursor: None,
            rebuild_budget_bytes: None,
            new_row_salt: None,
            projection_metadata: Some(&proj_meta),
            now_iso: "2026-04-01T00:00:02Z",
        },
    )
    .unwrap();
    assert_eq!(applied.accepted_update_ids, vec![uid]);
    assert_eq!(
        read_sendable_processed_cursor(
            &mut db_b,
            "notes",
            "loc-b",
            "doc-shared-1",
            &applied.frontier_version_vector,
        )
        .unwrap()
        .as_deref(),
        Some(uid)
    );
    let projs = list_document_projections_in_container(&mut db_b, "ctr-1").unwrap();
    assert_eq!(projs.len(), 1);
    assert_eq!(projs[0].title, "Hello from Device A!");

    assert_compaction_preserves_queued_row(&mut db_b, &applied.frontier_version_vector);
}

fn assert_compaction_preserves_queued_row(
    db_b: &mut tearleads_sqlite::NativeSqliteConnection,
    frontier_vv: &str,
) {
    // Queue a concurrent local edit on Device B, then compact settled tail rows:
    // DeferredTailSettlement.tla: settled remote row compacts, queued row MUST survive!
    let rec_b = reconstruct_document_from_storage(db_b, "notes", "loc-b", 202).unwrap();
    set_document_text(&rec_b.doc, "Hello from Device A + B!").unwrap();
    let delta_b = export_updates_since(&rec_b.doc, Some(frontier_vv)).unwrap();
    append_history_updates(
        db_b,
        &[DocumentHistoryUpdate {
            id: "hist-b-queued".to_owned(),
            app_kind: "notes".to_owned(),
            local_id: "loc-b".to_owned(),
            update_data: encode_base64(&delta_b),
            created_at: "2026-04-01T00:00:03Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "33333333-3333-4333-8333-333333333333".to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    let compact = compact_deferred_tail_cas(
        db_b,
        "notes",
        "loc-b",
        202,
        "rev-compact-1",
        "2026-04-01T00:00:04Z",
    )
    .unwrap();
    assert!(matches!(
        compact,
        TailCompactionOutcome::Compacted {
            settled_rows_deleted: 1,
            ..
        }
    ));
    let remaining_queued = list_queued_history_updates(db_b, "notes", "loc-b").unwrap();
    assert_eq!(remaining_queued.len(), 1);
    assert_eq!(remaining_queued[0].id, "hist-b-queued");
    assert_eq!(
        list_history_tail_updates(db_b, "notes", "loc-b")
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn query_document_pulls_and_pull_document_page_handle_sync_deferred_and_failures() {
    let clock = FixedClock(1_765_000_000_000);
    let make_frontier = |id: &str| DocumentPullFrontier {
        document_id: id.to_owned(),
        content_key_epoch: 1,
        expected_link_set_manifest_hash: "3".repeat(64),
        expected_target_hash: "5".repeat(64),
        local_version_vector: None,
        max_page_updates: Some(16),
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let batch_resp = json!({
        "results": [
            {
                "documentId": "doc-sync-1",
                "sync": {
                    "documentId": "doc-sync-1",
                    "acceptedOutgoingUpdateIds": [],
                    "commitLsn": "0/1",
                    "commitLsnMode": "tracked",
                    "contentKeyBundles": [],
                    "pullPage": {
                        "hasMore": false, "nextCursor": Value::Null,
                        "throughUpdateCount": 0, "throughUpdateId": Value::Null,
                    },
                    "updates": [],
                },
            },
            { "documentId": "doc-defer-2", "deferred": true },
            {
                "documentId": "doc-gone-3",
                "failure": {
                    "status": 404,
                    "body": { "code": "document_not_found", "error": "gone" },
                },
            },
        ],
    });
    let single_resp = json!({
        "documentId": "doc-single-4",
        "acceptedOutgoingUpdateIds": [],
        "commitLsn": "0/0",
        "commitLsnMode": "untracked",
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false, "nextCursor": Value::Null,
            "throughUpdateCount": 0, "throughUpdateId": Value::Null,
        },
        "updates": [],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &batch_resp),
        json_resp(200, &single_resp),
    ]);
    let mut client = authed_client(&mut http, &clock);

    let batch = query_document_pulls(
        &mut client,
        &[
            make_frontier("doc-sync-1"),
            make_frontier("doc-defer-2"),
            make_frontier("doc-gone-3"),
        ],
    )
    .unwrap();
    assert_eq!(batch.len(), 3);
    assert!(matches!(
        &batch[0],
        DocumentPullBatchResult::Sync { document_id, .. } if document_id == "doc-sync-1"
    ));
    assert!(matches!(
        &batch[1],
        DocumentPullBatchResult::Deferred { document_id } if document_id == "doc-defer-2"
    ));
    assert!(matches!(
        &batch[2],
        DocumentPullBatchResult::Failure {
            document_id,
            failure: DocumentPullItemFailure::NotFound { code, .. },
        } if document_id == "doc-gone-3" && code.as_deref() == Some("document_not_found")
    ));

    let single = pull_document_page(&mut client, &make_frontier("doc-single-4")).unwrap();
    assert_eq!(single.document_id, "doc-single-4");
    assert!(!single.commit_lsn_tracked);

    let item_402 = crate::sync::document_sync_wire::parse_pull_item_failure(&json!({
        "status": 402,
        "body": { "code": "org_paused", "organizationId": "org-1", "error": "paused" }
    }))
    .unwrap();
    #[cfg(feature = "billing")]
    assert!(matches!(
        item_402,
        DocumentPullItemFailure::PaymentRequired { organization_id: Some(ref id), .. } if id == "org-1"
    ));
    #[cfg(not(feature = "billing"))]
    assert!(matches!(
        item_402,
        DocumentPullItemFailure::Forbidden { code: Some(ref code), .. } if code == "org_paused"
    ));
}
