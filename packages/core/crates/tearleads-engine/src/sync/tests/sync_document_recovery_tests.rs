#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
    append_history_updates, list_history_tail_updates, list_queued_history_updates,
    save_history_checkpoint_cas,
};
use tearleads_client::sync::settlement::MAX_CONSECUTIVE_REKEY_ONLY_PASSES;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use super::sync_document_voids_tests::{
    WireUpdateTarget, build_encrypted_wire_update, make_apply_input, make_doc_auths,
    make_single_dek, make_valid_note_update_bytes, make_writer_keys,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector,
    export_full_history_snapshot, export_updates_since,
};
use crate::sync::SyncError;
use crate::sync::document_pull::judge_and_apply_pulled_document_page;
use crate::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates,
};
use crate::sync::document_sync_wire::{
    DocumentPeerFrontier, DocumentPullFrontier, DocumentSyncPullPageWire, DocumentSyncResponseWire,
};
use crate::sync::peer_rebase::{
    PeerRefusalKind, PeerRefusalRecovery, QueuedRangeBounds, plan_peer_refusal_recovery,
};
use crate::sync::tail_settlement::{TailCompactionOutcome, compact_deferred_tail_cas};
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

    // 3. NothingToCut (empty frontiers) and NothingToRelay (queued range already starts at 0).
    let no_cut = plan_peer_refusal_recovery(
        &live,
        600,
        PeerRefusalKind::PeerOwned,
        &[],
        Some(&committed_vv),
        &[],
        &queued,
    )
    .unwrap();
    assert!(matches!(no_cut, PeerRefusalRecovery::NothingToCut));
    let full_queued = [QueuedRangeBounds {
        partial_start_version_vector: String::new(),
        partial_end_version_vector: encode_version_vector(&live),
    }];
    let no_relay = plan_peer_refusal_recovery(
        &live,
        600,
        PeerRefusalKind::DependencyUncommitted,
        &[DocumentPeerFrontier {
            peer_id: "500".to_owned(),
            committed_end_counter: 0,
        }],
        Some(&committed_vv),
        &[],
        &full_queued,
    )
    .unwrap();
    assert!(matches!(no_relay, PeerRefusalRecovery::NothingToRelay));

    // 4. Security negative: reusing an existing peer ID (500) as new_peer MUST be refused!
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
        peer_signer_keys: None,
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
    assert!(matches!(out4, SyncError::HttpStatus(http) if http.status == 404));

    let out5 = push_queued_document_updates(&mut db, &mut client, &crypto, &mut rng, &make_req(0))
        .unwrap();
    assert!(matches!(out5, DocumentPushOutcome::AuthoritativeNotFound));
}

struct ConcurrentCheckpointBumper<'a, S: StoragePort> {
    inner: &'a mut S,
    bumped: bool,
}

impl<S: StoragePort> StoragePort for ConcurrentCheckpointBumper<'_, S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if !self.bumped
            && query.sql.starts_with("SAVEPOINT")
            && query.sql.contains("compact_deferred_tail")
        {
            self.bumped = true;
            let _ = self.inner.exec(&SqlQuery {
                sql: r#"UPDATE "document_history_checkpoints" SET revision = 'rev-concurrent'
                        WHERE app_kind = 'notes' AND local_id = 'loc-cas'"#
                    .to_owned(),
                bindings: Vec::new(),
            })?;
        }
        self.inner.exec(query)
    }

    fn exec_many(&mut self, sql: &str, batches: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.inner.exec_many(sql, batches)
    }
}

#[test]
fn compact_deferred_tail_cas_returns_cas_conflict_when_checkpoint_revision_changes() {
    let dir = TempTestDir::new("tail-cas-conflict");
    let mut db = open_chacha_db(&dir, "cas.db", 0x5a);
    let doc = create_document_with_peer_id(701).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "initial").unwrap();
    let snap = export_full_history_snapshot(&doc).unwrap();
    let base_vv = encode_version_vector(&doc);
    assert!(
        save_history_checkpoint_cas(
            &mut db,
            &DocumentHistoryCheckpoint {
                app_kind: "notes".to_owned(),
                local_id: "loc-cas".to_owned(),
                snapshot: encode_base64(&snap),
                end_version_vector: base_vv.clone(),
                revision: "rev-0".to_owned(),
                updated_at: "2026-04-01T00:00:00Z".to_owned(),
            },
            None,
        )
        .unwrap()
    );
    set_document_text(&doc, "settled edit").unwrap();
    let delta = export_updates_since(&doc, Some(&base_vv)).unwrap();
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "remote:settled-1".to_owned(),
            app_kind: "notes".to_owned(),
            local_id: "loc-cas".to_owned(),
            update_data: encode_base64(&delta),
            created_at: "2026-04-01T00:00:01Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    let mut racing = ConcurrentCheckpointBumper {
        inner: &mut db,
        bumped: false,
    };
    let out = compact_deferred_tail_cas(
        &mut racing,
        "notes",
        "loc-cas",
        701,
        "rev-1",
        "2026-04-01T00:00:02Z",
    )
    .unwrap();
    assert_eq!(out, TailCompactionOutcome::CasConflict);
    assert_eq!(
        list_history_tail_updates(&mut db, "notes", "loc-cas")
            .unwrap()
            .len(),
        1,
        "CAS conflict must preserve settled tail rows"
    );
}

#[test]
fn pull_never_pollutes_committed_version_with_unsent_queued_local_ops() {
    let dir = TempTestDir::new("pull-committed-vv");
    let mut db = open_chacha_db(&dir, "cvv.db", 0x5d);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(41);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x69_u8; 32]).unwrap();
    let dek = [0x8c_u8; 32];
    let deks = make_single_dek(dek);
    let writer_keys = make_writer_keys("writer-1", "dev-1", pub_k.clone());
    let doc_auths = make_doc_auths("doc-q", "org-1", "writer-1", "write");

    // Queue an UNSENT local edit authored by own peer 999.
    let local_doc = create_document_with_peer_id(999).unwrap();
    initialize_document_kind(&local_doc, "note").unwrap();
    set_document_text(&local_doc, "unsent local draft").unwrap();
    let unsent_bytes = export_updates_since(&local_doc, None).unwrap();
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "hist-unsent-1".to_owned(),
            app_kind: "notes".to_owned(),
            local_id: "loc-q".to_owned(),
            update_data: encode_base64(&unsent_bytes),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    // Pull a remote update authored by peer 303.
    let remote_bytes = make_valid_note_update_bytes();
    let u_rem = build_encrypted_wire_update(
        &mut rng,
        WireUpdateTarget::new("doc-q", "org-1", "cccccccc-cccc-4ccc-8ccc-cccccccccccc", 1),
        &dek,
        &remote_bytes,
        (&pub_k, &priv_k),
        false,
    );
    let expected_remote_vv = u_rem.partial_end_version_vector.clone();
    let resp = DocumentSyncResponseWire {
        document_id: "doc-q".to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some("0/7".to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            through_update_count: 1,
            through_update_id: Some(u_rem.id.clone()),
            ..DocumentSyncPullPageWire::default()
        },
        updates: vec![u_rem],
    };
    let _ = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &resp,
        &make_apply_input(
            "loc-q",
            &deks,
            &writer_keys,
            &doc_auths,
            None,
            "2026-04-01T00:00:01Z",
        ),
    )
    .unwrap();

    // committed_version MUST equal ONLY remote peer 303's end VV — NOT unsent peer 999!
    let row = get_document(&mut db, "notes", "loc-q").unwrap().unwrap();
    assert_eq!(
        row.committed_version.as_deref(),
        Some(expected_remote_vv.as_str())
    );
    assert_ne!(row.snapshot_end_version, expected_remote_vv);
}
