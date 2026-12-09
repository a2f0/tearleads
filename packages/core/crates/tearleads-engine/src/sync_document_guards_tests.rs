#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use serde_json::json;
use tearleads_client::ports::{BulkCryptoBackend, BulkCryptoPort, PortError};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, list_document_projections_in_container, upsert_document,
};
use tearleads_client::repos::verdicts::list_final_void_update_ids;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{create_document_with_peer_id, encode_version_vector};
use crate::materializer::DocumentMaterializationInput;
use crate::sync::containers::{
    ContainerDocumentLaneRequest, ContainerParentLaneRequest, crawl_container_document_lane,
    query_container_document_lanes, query_container_parent_lanes,
};
use crate::sync::document_pull::{
    ApplyPulledPageInput, DOCUMENT_VERDICT_JUDGE, judge_and_apply_pulled_document_page,
};
use crate::sync::document_sync_wire::{
    DocumentSyncPullPageWire, DocumentSyncResponseWire, DocumentSyncUpdateWire,
};
use crate::sync::document_write::{DocumentCreatePlanExpectation, create_document_on_server};
use crate::sync::{SyncError, hex_lower};
use crate::sync_document_voids_tests::{
    build_encrypted_wire_update, build_partial_taint_loro_blob, make_apply_input, make_doc_auths,
    make_single_dek, make_valid_note_update_bytes, seed_own_peer_tail,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

struct TransientIoCryptoPort;

impl BulkCryptoPort for TransientIoCryptoPort {
    fn backend(&self) -> BulkCryptoBackend {
        PureRustBulkCrypto.backend()
    }

    fn aes_256_gcm_seal(
        &self,
        _key: &[u8],
        _nonce: &[u8],
        _aad: &[u8],
        _plaintext: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        Err(PortError::Io("transient crypto IO error".to_owned()))
    }

    fn aes_256_gcm_open(
        &self,
        _key: &[u8],
        _nonce: &[u8],
        _aad: &[u8],
        _ciphertext_with_tag: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        Err(PortError::Io("transient crypto IO error".to_owned()))
    }

    fn sha256(&self, input: &[u8]) -> [u8; 32] {
        sha256_bytes(input)
    }
}

fn single_page_resp(
    doc_id: &str,
    lsn: &str,
    updates: Vec<DocumentSyncUpdateWire>,
) -> DocumentSyncResponseWire {
    DocumentSyncResponseWire {
        document_id: doc_id.to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        commit_lsn: Some(lsn.to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            has_more: false,
            next_cursor: None,
            through_update_count: i64::try_from(updates.len()).unwrap(),
            through_update_id: updates.last().map(|u| u.id.clone()),
        },
        updates,
    }
}

#[test]
fn last_voided_loro_update_rebuilds_clean_scratch_before_materializing_projection() {
    let dir = TempTestDir::new("voids-last-clean-scratch");
    let mut db = open_chacha_db(&dir, "last-void.db", 0x58);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(29);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x66_u8; 32]).unwrap();
    let real_dek = [0x8a_u8; 32];
    let real_deks = make_single_dek(real_dek);

    seed_own_peer_tail(&mut db);
    let expected_doc = create_document_with_peer_id(999).unwrap();
    initialize_document_kind(&expected_doc, "note").unwrap();
    set_document_text(&expected_doc, "own local original").unwrap();
    let expected_vv = encode_version_vector(&expected_doc);

    let reused_delta = build_partial_taint_loro_blob();
    let u_last_void = build_encrypted_wire_update(
        &mut rng,
        "doc-last",
        "org-1",
        "99999999-9999-4999-8999-999999999999",
        1,
        &real_dek,
        &reused_delta,
        &pub_k,
        &priv_k,
        false,
    );
    let resp = single_page_resp("doc-last", "0/5", vec![u_last_void.clone()]);
    let mut writer_keys = BTreeMap::new();
    writer_keys.insert(hex_lower(&sha256_bytes(&pub_k)), pub_k);
    let doc_auths = make_doc_auths("doc-last", "org-1", "writer-1", "write");
    let proj_meta = DocumentMaterializationInput {
        local_id: "loc-b",
        document_id: Some("doc-last"),
        container_id: Some("ctr-clean"),
        organization_id: Some("org-1"),
        icon: None,
        updated_at: "2026-04-01T00:00:05Z",
    };
    let out = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &resp,
        &ApplyPulledPageInput {
            projection_metadata: Some(&proj_meta),
            ..make_apply_input(
                "loc-b",
                &real_deks,
                &writer_keys,
                &doc_auths,
                None,
                "2026-04-01T00:00:05Z",
            )
        },
    )
    .unwrap();
    assert_eq!(out.voided_update_ids, vec![u_last_void.id]);
    assert_eq!(out.frontier_version_vector, expected_vv);
    let projs = list_document_projections_in_container(&mut db, "ctr-clean").unwrap();
    assert_eq!(projs.len(), 1);
    assert_eq!(projs[0].title, "own local original");

    // Cross-document rebind refusal: applying doc-other against loc-b bound to doc-last MUST fail!
    let other_resp = single_page_resp("doc-other", "0/5", Vec::new());
    let rebind_err = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &other_resp,
        &make_apply_input(
            "loc-b",
            &real_deks,
            &writer_keys,
            &doc_auths,
            None,
            "2026-04-01T00:00:06Z",
        ),
    )
    .unwrap_err();
    assert!(matches!(
        rebind_err,
        SyncError::Repo(RepoError::InvalidInput(_))
    ));
}

#[test]
fn write_auth_readonly_missing_auth_bad_fp_and_transient_crypto_errors_refuse() {
    let dir = TempTestDir::new("voids-security-guards");
    let mut db = open_chacha_db(&dir, "sec.db", 0x59);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(33);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x67_u8; 32]).unwrap();
    let real_dek = [0x8b_u8; 32];
    let real_deks = make_single_dek(real_dek);
    let valid_bytes = make_valid_note_update_bytes();

    let mut u_good = build_encrypted_wire_update(
        &mut rng,
        "doc-sec",
        "org-1",
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        1,
        &real_dek,
        &valid_bytes,
        &pub_k,
        &priv_k,
        false,
    );
    let mut writer_keys = BTreeMap::new();
    writer_keys.insert(hex_lower(&sha256_bytes(&pub_k)), pub_k);
    let write_auths = make_doc_auths("doc-sec", "org-1", "writer-1", "write");
    let readonly_auths = make_doc_auths("doc-sec", "org-1", "writer-1", "read");
    let empty_auths = BTreeMap::new();
    let good_resp = single_page_resp("doc-sec", "0/1", vec![u_good.clone()]);

    // Read-only member's validly signed update MUST be refused by assert_document_authorization!
    let ro_err = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &good_resp,
        &make_apply_input(
            "loc-sec",
            &real_deks,
            &writer_keys,
            &readonly_auths,
            None,
            "2026-04-01T00:00:00Z",
        ),
    )
    .unwrap_err();
    assert!(matches!(ro_err, SyncError::Keying(_)));

    // Missing documentAuthorization for (accessManifestHash, targetHash) MUST be refused!
    let missing_err = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &good_resp,
        &make_apply_input(
            "loc-sec",
            &real_deks,
            &writer_keys,
            &empty_auths,
            None,
            "2026-04-01T00:00:00Z",
        ),
    )
    .unwrap_err();
    assert!(matches!(missing_err, SyncError::Crypto(_)));

    // Transient BulkCryptoPort IO error MUST propagate without recording a void!
    let io_err = judge_and_apply_pulled_document_page(
        &mut db,
        &TransientIoCryptoPort,
        &good_resp,
        &make_apply_input(
            "loc-sec",
            &real_deks,
            &writer_keys,
            &write_auths,
            None,
            "2026-04-01T00:00:00Z",
        ),
    )
    .unwrap_err();
    assert!(matches!(io_err, SyncError::Port(PortError::Io(_))));
    assert_eq!(
        list_final_void_update_ids(&mut db, "doc-sec", DOCUMENT_VERDICT_JUDGE)
            .unwrap()
            .len(),
        0
    );

    // Server authorFingerprint mismatch MUST fail before decrypt!
    u_good.author_fingerprint = "0".repeat(64);
    let bad_fp_resp = DocumentSyncResponseWire {
        updates: vec![u_good],
        ..good_resp
    };
    let fp_err = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &bad_fp_resp,
        &make_apply_input(
            "loc-sec",
            &real_deks,
            &writer_keys,
            &write_auths,
            None,
            "2026-04-01T00:00:01Z",
        ),
    )
    .unwrap_err();
    assert!(matches!(fp_err, SyncError::Crypto(_)));
}

#[test]
fn document_create_ack_refuses_mismatched_id_seed_and_invalid_lsn() {
    let dir = TempTestDir::new("doc-create-guards");
    let mut db = open_chacha_db(&dir, "create-g.db", 0x5b);
    let clock = FixedClock(1_765_000_000_000);
    let wrong_id = json!({
        "id": "doc-other", "bundleDigest": "a".repeat(64), "contentKeyEpoch": 1,
        "eventHash": "b".repeat(64), "manifestHash": "c".repeat(64),
        "targetHash": "d".repeat(64), "createdAt": "2026-04-01T00:00:00Z",
    });
    let wrong_seed = json!({
        "id": "doc-1", "bundleDigest": "a".repeat(64), "contentKeyEpoch": 1,
        "eventHash": "b".repeat(64), "manifestHash": "c".repeat(64),
        "targetHash": "d".repeat(64), "createdAt": "2026-04-01T00:00:00Z",
        "initialSync": { "acceptedOutgoingUpdateIds": ["other-uid"], "commitLsn": "0/10" },
    });
    let bad_lsn = json!({
        "id": "doc-1", "bundleDigest": "a".repeat(64), "contentKeyEpoch": 1,
        "eventHash": "b".repeat(64), "manifestHash": "c".repeat(64),
        "targetHash": "d".repeat(64), "createdAt": "2026-04-01T00:00:00Z",
        "initialSync": { "acceptedOutgoingUpdateIds": ["seed-1"], "commitLsn": "not-an-lsn" },
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &wrong_id),
        json_resp(200, &wrong_seed),
        json_resp(200, &bad_lsn),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let exp = DocumentCreatePlanExpectation {
        expected_document_id: "doc-1",
        expected_event_hash: &"b".repeat(64),
        expected_manifest_hash: &"c".repeat(64),
        expected_target_hash: &"d".repeat(64),
        expected_seed_update_id: Some("seed-1"),
    };
    assert!(matches!(
        create_document_on_server(&mut db, &mut client, &json!({}), &exp, None),
        Err(SyncError::Crypto(_))
    ));
    assert!(matches!(
        create_document_on_server(&mut db, &mut client, &json!({}), &exp, None),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        create_document_on_server(&mut db, &mut client, &json!({}), &exp, None),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn container_lane_wire_refuses_ids_only_and_heads_only_shape_mismatches() {
    let clock = FixedClock(1_765_000_000_000);
    let bad_ids_only = json!({
        "results": [{
            "laneId": "root",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null },
        }],
    });
    let bad_heads_only = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": { "items": [], "tombstones": [], "hasMore": false, "nextWatermark": null },
        }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &bad_ids_only),
        json_resp(200, &bad_heads_only),
    ]);
    let mut client = authed_client(&mut http, &clock);

    assert!(matches!(
        query_container_parent_lanes(
            &mut client,
            &[ContainerParentLaneRequest {
                lane_id: "root".to_owned(),
                parent_id: None,
                watermark: None,
                limit: Some(10),
                ids_only: true,
            }],
        ),
        Err(SyncError::Protocol(_))
    ));
    assert!(matches!(
        query_container_document_lanes(
            &mut client,
            &[ContainerDocumentLaneRequest {
                lane_id: "docs:ctr-1".to_owned(),
                container_id: "ctr-1".to_owned(),
                watermark: None,
                limit: Some(10),
                heads_only: true,
            }],
            None,
        ),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn document_lane_refuses_unlinked_container_and_local_id_collision() {
    let dir = TempTestDir::new("lane-shape-guards");
    let mut db = open_chacha_db(&dir, "lane-g.db", 0x5c);
    let clock = FixedClock(1_765_000_000_000);
    let unlinked_doc = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "doc-unlinked", "currentAccessEpoch": 1,
                    "currentAccessStateHash": "1".repeat(64), "effectiveAccessLevel": "read",
                    "linkedContainerIds": ["ctr-other"], "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:00Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let colliding_doc = json!({
        "results": [{
            "laneId": "docs:ctr-1",
            "page": {
                "items": [{
                    "id": "loc-clash", "currentAccessEpoch": 1,
                    "currentAccessStateHash": "1".repeat(64), "effectiveAccessLevel": "read",
                    "linkedContainerIds": ["ctr-1"], "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:00Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &unlinked_doc),
        json_resp(200, &colliding_doc),
    ]);
    let mut client = authed_client(&mut http, &clock);

    assert!(matches!(
        crawl_container_document_lane(
            &mut db,
            &mut client,
            "ctr-1",
            "notes",
            None,
            "2026-04-01T00:00:00Z"
        ),
        Err(SyncError::Protocol(_))
    ));

    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: "notes".to_owned(),
            local_id: "loc-clash".to_owned(),
            document_id: Some("doc-different".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    assert!(matches!(
        crawl_container_document_lane(
            &mut db,
            &mut client,
            "ctr-1",
            "notes",
            None,
            "2026-04-01T00:00:01Z"
        ),
        Err(SyncError::Repo(RepoError::InvalidInput(_)))
    ));
}
