#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates, list_queued_history_updates,
};
use tearleads_client::sync::settlement::MAX_CONSECUTIVE_REKEY_ONLY_PASSES;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::sync::SyncError;
use crate::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates,
};
use crate::sync::document_sync_wire::{DocumentPeerFrontier, DocumentPullFrontier};
use crate::sync::peer_rebase::{
    PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds, plan_peer_refusal_recovery,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

#[test]
fn peer_refusal_recovery_rebases_unsent_ops_relays_lost_history_and_rejects_forged_cuts() {
    let live = create_document_with_peer_id(500).unwrap();
    initialize_document_kind(&live, "note").unwrap();
    set_document_text(&live, "base").unwrap();
    let committed_vv = encode_version_vector(&live);
    let committed_counter = live.oplog_vv().get(&500).copied().unwrap();

    set_document_text(&live, "base + local edit").unwrap();
    let end_vv = encode_version_vector(&live);
    let queued = [QueuedRangeBounds {
        partial_start_version_vector: committed_vv.clone(),
        partial_end_version_vector: end_vv,
    }];

    // 1. 409 document_sync_peer_owned -> rebases unsent ops onto peer 600, preserving deep value!
    let rebase = plan_peer_refusal_recovery(
        &live,
        600,
        PeerRefusalKind::PeerOwned,
        &[DocumentPeerFrontier {
            peer_id: "500".to_owned(),
            committed_end_counter: committed_counter,
        }],
        Some(&committed_vv),
        &[],
        &queued,
    )
    .unwrap();
    match rebase {
        PeerRefusalRecovery::Rebase {
            fork, update_bytes, ..
        } => {
            assert_eq!(fork.get_deep_value(), live.get_deep_value());
            assert!(fork.oplog_vv().get(&600).copied().unwrap_or(0) > 0);
            assert_eq!(
                fork.oplog_vv().get(&500).copied().unwrap_or(0),
                committed_counter
            );
            assert_ne!(update_bytes.len(), 0);
        }
        other => panic!("expected Rebase, got {other:?}"),
    }

    // 2. 409 document_sync_dependency_uncommitted at counter 0 -> Relay lost committed + unsent!
    let relay = plan_peer_refusal_recovery(
        &live,
        600,
        PeerRefusalKind::DependencyUncommitted,
        &[DocumentPeerFrontier {
            peer_id: "500".to_owned(),
            committed_end_counter: 0,
        }],
        Some(&committed_vv),
        &[],
        &queued,
    )
    .unwrap();
    assert!(matches!(
        relay,
        PeerRefusalRecovery::Relay { update_bytes, .. } if !update_bytes.is_empty()
    ));

    // 3. Security negative: reusing an existing peer ID (500) as new_peer MUST be refused!
    assert!(
        plan_peer_refusal_recovery(
            &live,
            500,
            PeerRefusalKind::PeerOwned,
            &[DocumentPeerFrontier {
                peer_id: "500".to_owned(),
                committed_end_counter: committed_counter,
            }],
            Some(&committed_vv),
            &[],
            &queued,
        )
        .is_err()
    );
}

fn seed_queued_doc_for_conflict_test(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    let _ = upsert_document(
        db,
        &DocumentRecord {
            app_kind: "notes".to_owned(),
            local_id: "loc-c".to_owned(),
            document_id: Some("doc-c".to_owned()),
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
    let doc = create_document_with_peer_id(700).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "queued edit").unwrap();
    let upd = export_updates_since(&doc, None).unwrap();
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: "hist-c-1".to_owned(),
            app_kind: "notes".to_owned(),
            local_id: "loc-c".to_owned(),
            update_data: encode_base64(&upd),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "88888888-8888-4888-8888-888888888888".to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

#[test]
fn push_handles_409_rekey_bound_400_epoch_ahead_and_authoritative_404_rules() {
    let dir = TempTestDir::new("push-conflicts");
    let mut db = open_chacha_db(&dir, "push.db", 0x55);
    seed_queued_doc_for_conflict_test(&mut db);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(31);
    let clock = FixedClock(1_765_000_000_000);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x64_u8; 32]).unwrap();
    let dek = [0x44_u8; 32];

    let frontier = DocumentPullFrontier {
        document_id: "doc-c".to_owned(),
        content_key_epoch: 2,
        expected_link_set_manifest_hash: "3".repeat(64),
        expected_target_hash: "5".repeat(64),
        local_version_vector: None,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let mut http = ScriptedHttp::new(vec![
        json_resp(409, &json!({ "code": "document_sync_update_id_conflict" })),
        json_resp(409, &json!({ "code": "document_sync_update_id_conflict" })),
        json_resp(
            400,
            &json!({ "code": "document_sync_content_key_epoch_ahead" }),
        ),
        json_resp(404, &json!({ "error": "proxy 404" })),
        json_resp(
            404,
            &json!({ "code": "document_not_found", "error": "gone" }),
        ),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let auth_refs = json!([]);
    let deps = vec!["1".repeat(64)];
    let make_req = |rekey_passes: u32| DocumentPushRequest {
        app_kind: "notes",
        local_id: "loc-c",
        organization_id: "org-1",
        frontier: &frontier,
        current_dek: Zeroizing::new(dek),
        authorizing_container_path_refs: &auth_refs,
        dependency_manifest_hashes: &deps,
        writer_user_id: "alice",
        writer_device_id: "dev-1",
        writer_public_key: &pub_k,
        writer_secret_key: Zeroizing::new(priv_k.clone()),
        content_key_bundle: None,
        rekey_only_pass_count: rekey_passes,
        now_iso: "2026-04-01T00:00:01.000Z",
    };

    let old_uid = match &list_queued_history_updates(&mut db, "notes", "loc-c").unwrap()[0].state {
        HistoryUpdateState::QueuedLocal { update_id, .. } => update_id.clone(),
        _ => unreachable!(),
    };
    let out1 = push_queued_document_updates(&mut db, &mut client, &crypto, &mut rng, &make_req(0))
        .unwrap();
    assert!(matches!(
        out1,
        DocumentPushOutcome::RekeyedForRetry { rekeyed_count: 1, ref settlement }
            if settlement.should_rearm && settlement.next_rekey_only_pass_count == 1
    ));
    let new_uid = match &list_queued_history_updates(&mut db, "notes", "loc-c").unwrap()[0].state {
        HistoryUpdateState::QueuedLocal { update_id, .. } => update_id.clone(),
        _ => unreachable!(),
    };
    assert_ne!(old_uid, new_uid);

    let out2 = push_queued_document_updates(
        &mut db,
        &mut client,
        &crypto,
        &mut rng,
        &make_req(MAX_CONSECUTIVE_REKEY_ONLY_PASSES),
    )
    .unwrap();
    assert!(matches!(
        out2,
        DocumentPushOutcome::RekeyedForRetry { ref settlement, .. } if !settlement.should_rearm
    ));

    let out3 = push_queued_document_updates(&mut db, &mut client, &crypto, &mut rng, &make_req(0))
        .unwrap();
    assert!(matches!(out3, DocumentPushOutcome::ContentKeyEpochAhead));

    let out4 = push_queued_document_updates(&mut db, &mut client, &crypto, &mut rng, &make_req(0))
        .unwrap_err();
    assert!(matches!(out4, SyncError::HttpStatus { status: 404, .. }));

    let out5 = push_queued_document_updates(&mut db, &mut client, &crypto, &mut rng, &make_req(0))
        .unwrap();
    assert!(matches!(out5, DocumentPushOutcome::AuthoritativeNotFound));
}
