#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
    append_remote_history_updates_idempotent, list_history_tail_updates,
};
use tearleads_client::repos::tombstone_holds::list_shown_document_container_links;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector,
    encode_version_vector_counters, export_full_history_snapshot, export_updates_since,
    import_snapshot, import_update_slice,
};
use crate::sync::SyncError;
use crate::sync::containers::crawl_container_document_lane;
use crate::sync::document_push::{DocumentPushRequest, push_queued_document_updates};
use crate::sync::document_sync_wire::{
    DocumentPeerFrontier, DocumentPullFrontier, parse_document_sync_response,
};
use crate::sync::peer_rebase::{PeerRefusalKind, PeerRefusalRecovery, plan_peer_refusal_recovery};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, read_document_head};

#[test]
fn close_causal_cut_transitively_cuts_dependent_peers_and_preserves_independent_ops() {
    // Peer 101 initializes note ("base") -> committed.
    let doc_a = create_document_with_peer_id(101).unwrap();
    initialize_document_kind(&doc_a, "note").unwrap();
    set_document_text(&doc_a, "base").unwrap();
    let base_snap = export_full_history_snapshot(&doc_a).unwrap();
    let init_end_101 = *doc_a.oplog_vv().get(&101).unwrap();

    // Peer 202 writes independent edit B0 from base -> committed alongside base.
    let doc_b = create_document_with_peer_id(202).unwrap();
    import_snapshot(&doc_b, &base_snap).unwrap();
    doc_b.get_text("text").insert(0, "B0:").unwrap();
    doc_b.commit();
    let b0_end_202 = *doc_b.oplog_vv().get(&202).unwrap();
    let committed_vv = encode_version_vector(&doc_b);

    // Peer 101 writes unsent edit A1 ("+A1").
    let a_before = encode_version_vector(&doc_a);
    doc_a.get_text("text").insert(4, "+A1").unwrap();
    doc_a.commit();
    let u_a1 = export_updates_since(&doc_a, Some(&a_before)).unwrap();

    // Peer 202 imports unsent A1 and writes dependent edit B1 ("+B1").
    import_update_slice(&doc_b, &u_a1).unwrap();
    let len_b = doc_b.get_text("text").len_unicode();
    doc_b.get_text("text").insert(len_b, "+B1").unwrap();
    doc_b.commit();
    let b_snap = export_full_history_snapshot(&doc_b).unwrap();

    // Peer 303 imports B1 and writes transitively-dependent edit C1 ("+C1").
    let doc_c = create_document_with_peer_id(303).unwrap();
    import_snapshot(&doc_c, &b_snap).unwrap();
    let len_c = doc_c.get_text("text").len_unicode();
    doc_c.get_text("text").insert(len_c, "+C1").unwrap();
    doc_c.commit();

    // Server refuses ONLY peer 101 back to init_end_101.
    // Peer 202's B1 and Peer 303's C1 depend transitively on A1 so BOTH must be cut,
    // while Peer 202's independent committed B0 must stay kept!
    let recovery = plan_peer_refusal_recovery(
        &doc_c,
        999,
        PeerRefusalKind::PeerOwned,
        &[DocumentPeerFrontier {
            peer_id: "101".to_owned(),
            committed_end_counter: init_end_101,
        }],
        Some(&committed_vv),
        &[Some(&committed_vv)],
        &[],
    )
    .unwrap();
    let PeerRefusalRecovery::Rebase { fork, .. } = recovery else {
        panic!("expected Rebase, got {recovery:?}");
    };
    assert_eq!(fork.get_deep_value(), doc_c.get_deep_value());
    let fork_vv = fork.oplog_vv();
    assert_eq!(fork_vv.get(&101).copied().unwrap_or(0), init_end_101);
    assert_eq!(fork_vv.get(&202).copied().unwrap_or(0), b0_end_202);
    assert_eq!(fork_vv.get(&303).copied().unwrap_or(0), 0);
    assert!(fork_vv.get(&999).copied().unwrap_or(0) > 0);

    // Forged committed_version claiming B1 is committed while A1 is NOT committed MUST fail!
    let b1_end_202 = *doc_b.oplog_vv().get(&202).unwrap();
    let forged_map = tearleads_core::canonical::StringMap::from([
        ("101".to_owned(), init_end_101),
        ("202".to_owned(), b1_end_202),
    ]);
    let forged_committed = encode_version_vector_counters(&forged_map).unwrap();
    let err = plan_peer_refusal_recovery(
        &doc_c,
        999,
        PeerRefusalKind::PeerOwned,
        &[DocumentPeerFrontier {
            peer_id: "101".to_owned(),
            committed_end_counter: init_end_101,
        }],
        Some(&forged_committed),
        &[Some(&committed_vv)],
        &[],
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)));
}

#[test]
fn close_causal_cut_handles_split_mid_change_counters_and_multi_change_walk() {
    let doc_a = create_document_with_peer_id(101).unwrap();
    doc_a.get_text("text").insert(0, "!").unwrap();
    doc_a.commit();
    let c0 = *doc_a.oplog_vv().get(&101).unwrap();
    let base_vv = encode_version_vector(&doc_a);

    // One multi-char Loro change covering [c0, c0 + 6).
    doc_a.get_text("text").insert(1, "abcdef").unwrap();
    doc_a.commit();
    assert_eq!(*doc_a.oplog_vv().get(&101).unwrap(), c0 + 6);
    let snap_a = export_full_history_snapshot(&doc_a).unwrap();

    // Peer 202 imports all of "!abcdef" and creates two separate multi-counter changes
    // whose counters depend on peer 101's mid-change suffix [c0+3, c0+6).
    let doc_b = create_document_with_peer_id(202).unwrap();
    import_snapshot(&doc_b, &snap_a).unwrap();
    doc_b.get_text("text").insert(7, "XYZ").unwrap();
    doc_b.commit();
    doc_b.get_text("text").insert(10, "UVW").unwrap();
    doc_b.commit();

    // Cut peer 101 mid-change at c0 + 3 (leaving "abc" kept, cutting "def" + XYZ + UVW).
    let mid_cut = c0 + 3;
    let recovery = plan_peer_refusal_recovery(
        &doc_b,
        888,
        PeerRefusalKind::PeerOwned,
        &[DocumentPeerFrontier {
            peer_id: "101".to_owned(),
            committed_end_counter: mid_cut,
        }],
        Some(&base_vv),
        &[Some(&base_vv)],
        &[],
    )
    .unwrap();
    let PeerRefusalRecovery::Rebase { fork, .. } = recovery else {
        panic!("expected mid-change Rebase, got {recovery:?}");
    };
    assert_eq!(fork.get_deep_value(), doc_b.get_deep_value());
    let fork_vv = fork.oplog_vv();
    assert_eq!(fork_vv.get(&101).copied().unwrap_or(0), mid_cut);
    assert_eq!(fork_vv.get(&202).copied().unwrap_or(0), 0);
    assert!(fork_vv.get(&888).copied().unwrap_or(0) > 0);
}

#[test]
fn tracked_commit_lsn_validation_refuses_malformed_lsn() {
    let bad_lsn_resp = json!({
        "documentId": "doc-1",
        "acceptedOutgoingUpdateIds": [],
        "commitLsn": "not-a-wal-lsn",
        "commitLsnMode": "tracked",
        "contentKeyBundles": [],
        "pullPage": { "hasMore": false, "nextCursor": null, "throughUpdateCount": 0, "throughUpdateId": null },
        "updates": [],
    });
    assert!(matches!(
        parse_document_sync_response(&bad_lsn_resp, "doc-1", 1),
        Err(SyncError::Protocol(_))
    ));
}

#[test]
fn cross_document_push_settlement_refuses_rebind() {
    let dir = TempTestDir::new("push-rebind-guard");
    let mut db = open_chacha_db(&dir, "push-rb.db", 0x66);
    let clock = FixedClock(1_765_000_000_000);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(77);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x77_u8; 32]).unwrap();

    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: "notes".to_owned(),
            local_id: "loc-bound".to_owned(),
            document_id: Some("doc-original".to_owned()),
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
    let doc = create_document_with_peer_id(505).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "draft").unwrap();
    let upd_bytes = export_updates_since(&doc, None).unwrap();
    let uid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "hist-1".to_owned(),
            app_kind: "notes".to_owned(),
            local_id: "loc-bound".to_owned(),
            update_data: encode_base64(&upd_bytes),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: uid.to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    let ok_resp = json!({
        "documentId": "doc-different",
        "acceptedOutgoingUpdateIds": [uid],
        "commitLsn": "0/1A",
        "commitLsnMode": "tracked",
        "contentKeyBundles": [],
        "pullPage": { "hasMore": false, "nextCursor": null, "throughUpdateCount": 0, "throughUpdateId": null },
        "updates": [],
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &ok_resp)]);
    let mut client = authed_client(&mut http, &clock);
    let frontier = DocumentPullFrontier {
        document_id: "doc-different".to_owned(),
        content_key_epoch: 1,
        expected_link_set_manifest_hash: "a".repeat(64),
        expected_target_hash: "b".repeat(64),
        local_version_vector: None,
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let deps = vec!["1".repeat(64)];
    let req = DocumentPushRequest {
        app_kind: "notes",
        local_id: "loc-bound",
        organization_id: "org-1",
        frontier: &frontier,
        current_dek: Zeroizing::new([0x33_u8; 32]),
        authorizing_container_path_refs: &json!([]),
        dependency_manifest_hashes: &deps,
        writer_user_id: "user-1",
        writer_device_id: "dev-1",
        writer_public_key: &pub_k,
        writer_secret_key: Zeroizing::new(priv_k),
        content_key_bundle: None,
        peer_signer_keys: None,
        rekey_only_pass_count: 0,
        now_iso: "2026-04-01T00:00:01.000Z",
    };
    assert!(matches!(
        push_queued_document_updates(&mut db, &mut client, &crypto, &mut rng, &req),
        Err(SyncError::Repo(RepoError::InvalidInput(_)))
    ));
}

#[test]
fn idempotent_remote_history_insert_ignores_duplicate_pk() {
    let dir = TempTestDir::new("history-on-conflict");
    let mut db = open_chacha_db(&dir, "hist-oc.db", 0x67);
    let doc = create_document_with_peer_id(506).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "remote").unwrap();
    let upd_bytes = export_updates_since(&doc, None).unwrap();
    let remote_row = DocumentHistoryUpdate {
        id: "remote:u-1".to_owned(),
        app_kind: "notes".to_owned(),
        local_id: "loc-dup".to_owned(),
        update_data: encode_base64(&upd_bytes),
        created_at: "2026-04-01T00:00:02Z".to_owned(),
        state: HistoryUpdateState::SettledTail {
            origin: SettledTailOrigin::Remote,
            rekey_count: 0,
        },
    };
    append_remote_history_updates_idempotent(&mut db, std::slice::from_ref(&remote_row)).unwrap();
    append_remote_history_updates_idempotent(&mut db, &[remote_row]).unwrap();
    assert_eq!(
        list_history_tail_updates(&mut db, "notes", "loc-dup")
            .unwrap()
            .len(),
        1
    );
}

fn query_links_for_doc_id(db: &mut impl StoragePort, doc_id: &str) -> Vec<String> {
    let res = db
        .exec(&SqlQuery {
            sql: r#"SELECT container_id FROM "document_container_projection"
                    WHERE document_id = ?1 ORDER BY container_id ASC"#
                .to_owned(),
            bindings: vec![SqlValue::Text(doc_id.to_owned())],
        })
        .unwrap();
    res.rows
        .iter()
        .filter_map(|r| match r.columns.get("container_id") {
            Some(SqlValue::Text(s)) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn document_lane_links_and_unlinks_use_server_document_id_when_local_id_differs() {
    let dir = TempTestDir::new("doc-lane-server-id-links");
    let mut db = open_chacha_db(&dir, "srv-links.db", 0x6a);
    let clock = FixedClock(1_765_000_000_000);

    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: "notes".to_owned(),
            local_id: "loc-uuid-99".to_owned(),
            document_id: Some("doc-srv-99".to_owned()),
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
            snapshot_end_version: "v1".to_owned(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    replace_document_container_links(&mut db, "doc-srv-99", &["ctr-old"], "2026-04-01T00:00:00Z")
        .unwrap();

    let discover_page = json!({
        "results": [{
            "laneId": "docs:ctr-live",
            "page": {
                "items": [{
                    "id": "doc-srv-99", "currentAccessEpoch": 2,
                    "currentAccessStateHash": "2".repeat(64), "effectiveAccessLevel": "admin",
                    "linkedContainerIds": ["ctr-live", "ctr-extra"], "updateCount": 1,
                    "createdAt": "2026-04-01T00:00:00Z", "updatedAt": "2026-04-01T00:00:01Z",
                }],
                "tombstones": [], "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let unlink_page = json!({
        "results": [{
            "laneId": "docs:ctr-live",
            "page": {
                "items": [],
                "tombstones": [{
                    "containerId": "ctr-live", "documentId": "doc-srv-99",
                    "updatedAt": "2026-04-01T00:00:02Z",
                }],
                "hasMore": false, "nextWatermark": null,
            },
        }],
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &discover_page),
        json_resp(200, &unlink_page),
    ]);
    let mut client = authed_client(&mut http, &clock);

    let out_disc = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "ctr-live",
        "notes",
        None,
        "2026-04-01T00:00:01Z",
    )
    .unwrap();
    assert_eq!(out_disc.discovered_document_ids, vec!["doc-srv-99"]);
    let in_both = ["ctr-live", "ctr-extra"];
    read_document_head(&mut db, "notes", "doc-srv-99", 2, &in_both);
    assert_eq!(
        query_links_for_doc_id(&mut db, "doc-srv-99"),
        vec!["ctr-extra".to_owned(), "ctr-live".to_owned()]
    );
    assert_eq!(
        query_links_for_doc_id(&mut db, "loc-uuid-99"),
        Vec::<String>::new()
    );

    let out_unlink = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client,
        "ctr-live",
        "notes",
        None,
        "2026-04-01T00:00:02Z",
    )
    .unwrap();
    assert_eq!(out_unlink.unplaced_document_ids, vec!["doc-srv-99"]);
    assert_eq!(
        list_shown_document_container_links(&mut db, "doc-srv-99").unwrap(),
        vec!["ctr-extra".to_owned()]
    );
    read_document_head(&mut db, "notes", "doc-srv-99", 3, &["ctr-extra"]);
    let links = query_links_for_doc_id(&mut db, "doc-srv-99");
    assert_eq!(links, ["ctr-extra"]);
}

#[test]
fn document_verdict_judge_matches_locked_loro_version() {
    let lock = include_str!("../../../../../Cargo.lock");
    let mut lines = lock.lines();
    let mut loro_version = None;
    while let Some(line) = lines.next() {
        if line.trim() == r#"name = "loro""# {
            if let Some(ver_line) = lines.next() {
                loro_version = ver_line
                    .trim()
                    .strip_prefix("version = \"")
                    .and_then(|s| s.strip_suffix('"'));
            }
            break;
        }
    }
    let version = loro_version.expect("Cargo.lock must contain a resolved loro package version");
    assert_eq!(
        crate::sync::document_pull::DOCUMENT_VERDICT_JUDGE,
        format!("void-rules-8:loro-rs-{version}"),
        "DOCUMENT_VERDICT_JUDGE must be bumped whenever loro is upgraded in Cargo.lock"
    );
}
