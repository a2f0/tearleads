#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, SettledTailOrigin,
    append_history_updates, list_queued_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::document_shape::{
    initialize_document_kind, read_document_text, set_document_text,
};
use crate::crdt::{
    create_document_with_peer_id, empty_version_vector, encode_base64, encode_version_vector,
    export_updates_since, import_updates,
};
use crate::sync::document_sync_wire::DocumentPeerFrontier;
use crate::sync::executor_doc_pull::apply_peer_refusal_recovery;
use crate::sync::peer_rebase::PeerRefusalKind;
use crate::sync::tail_settlement::{extract_update_peer_ids, reconstruct_document_from_storage};
use crate::test_support::TestRng;

fn doc_row(local_id: &str, committed_version: Option<&str>) -> DocumentRecord {
    DocumentRecord {
        app_kind: "note".to_owned(),
        local_id: local_id.to_owned(),
        document_id: Some(format!("doc-{local_id}")),
        access_epoch: 1,
        access_state_hash: Some("a".repeat(64)),
        effective_access_level: "write".to_owned(),
        last_commit_lsn: None,
        pending_base_version: committed_version.map(str::to_owned),
        pull_continuation: None,
        peer_salt: None,
        committed_version: committed_version.map(str::to_owned),
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        sync_failure: DocumentSyncFailure::None,
        restored_from_backup: false,
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    }
}

fn history_row(
    id: &str,
    local_id: &str,
    bytes: &[u8],
    created_at: &str,
    state: HistoryUpdateState,
) -> DocumentHistoryUpdate {
    DocumentHistoryUpdate {
        id: id.to_owned(),
        app_kind: "note".to_owned(),
        local_id: local_id.to_owned(),
        update_data: encode_base64(bytes),
        created_at: created_at.to_owned(),
        state,
    }
}

#[test]
fn peer_relay_recovery_splits_recovery_and_live_peers() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();

    let pre_doc = create_document_with_peer_id(10).unwrap();
    initialize_document_kind(&pre_doc, "note").unwrap();
    set_document_text(&pre_doc, "Pre-1").unwrap();
    let pre1_bytes = export_updates_since(&pre_doc, None).unwrap();
    let pre1_vv = encode_version_vector(&pre_doc);
    set_document_text(&pre_doc, "Pre-1 + Pre-2").unwrap();
    let pre2_bytes = export_updates_since(&pre_doc, Some(&pre1_vv)).unwrap();
    let pre2_vv = encode_version_vector(&pre_doc);

    let live_doc = create_document_with_peer_id(42).unwrap();
    import_updates(&live_doc, &[&pre1_bytes, &pre2_bytes]).unwrap();
    set_document_text(&live_doc, "Pre-1 + Pre-2 + live").unwrap();
    let live_bytes = export_updates_since(&live_doc, Some(&pre2_vv)).unwrap();
    let live_vv = encode_version_vector(&live_doc);

    let _ = upsert_document(&mut storage, &doc_row("loc-split", Some(&pre1_vv))).unwrap();
    let remote = HistoryUpdateState::SettledTail {
        origin: SettledTailOrigin::Remote,
        rekey_count: 0,
    };
    append_history_updates(
        &mut storage,
        &[
            history_row(
                "remote:pre1",
                "loc-split",
                &pre1_bytes,
                "2026-04-07T00:00:00.000Z",
                remote.clone(),
            ),
            history_row(
                "remote:pre2",
                "loc-split",
                &pre2_bytes,
                "2026-04-07T00:00:00.500Z",
                remote,
            ),
            history_row(
                "recovery:pre-seed",
                "loc-split",
                &pre2_bytes,
                "2026-04-07T00:00:01.000Z",
                HistoryUpdateState::Outbox {
                    update_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                    rekey_count: 0,
                    partial: Some(PartialVersionRange {
                        start_version_vector: pre1_vv,
                        end_version_vector: pre2_vv.clone(),
                    }),
                },
            ),
            history_row(
                "local:live-1",
                "loc-split",
                &live_bytes,
                "2026-04-07T00:00:02.000Z",
                HistoryUpdateState::QueuedLocal {
                    update_id: "22222222-2222-4222-8222-222222222222".to_owned(),
                    rekey_count: 0,
                    partial: Some(PartialVersionRange {
                        start_version_vector: pre2_vv,
                        end_version_vector: live_vv,
                    }),
                },
            ),
        ],
    )
    .unwrap();

    let mut rng = TestRng(88);
    let recovered = apply_peer_refusal_recovery(
        &mut storage,
        &mut rng,
        None,
        42,
        "user-1",
        "note",
        "loc-split",
        PeerRefusalKind::DependencyUncommitted,
        &[DocumentPeerFrontier {
            peer_id: "10".to_owned(),
            committed_end_counter: 0,
        }],
        "2026-04-07T00:00:03.000Z",
    )
    .unwrap();
    assert!(recovered);

    let queued = list_queued_history_updates(&mut storage, "note", "loc-split").unwrap();
    assert_eq!(
        queued.len(),
        2,
        "recovery and live peers must emit separate rows"
    );
    assert!(queued[0].id.starts_with("recovery:"));
    assert_eq!(extract_update_peer_ids(&queued[0].update_data), vec!["10"]);
    assert!(queued[1].id.starts_with("outbox:"));
    assert!(!queued[1].id.starts_with("recovery:"));
    assert_eq!(extract_update_peer_ids(&queued[1].update_data), vec!["42"]);

    let recon = reconstruct_document_from_storage(&mut storage, "note", "loc-split", 42).unwrap();
    assert_eq!(read_document_text(&recon.doc), "Pre-1 + Pre-2 + live");
}

#[test]
fn peer_rebase_with_queued_recovery_row_never_tags_fresh_peer_as_recovery() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();

    let pre_doc = create_document_with_peer_id(10).unwrap();
    initialize_document_kind(&pre_doc, "note").unwrap();
    set_document_text(&pre_doc, "Pre-purge").unwrap();
    let pre_bytes = export_updates_since(&pre_doc, None).unwrap();
    let pre_vv = encode_version_vector(&pre_doc);

    let _ = upsert_document(&mut storage, &doc_row("loc-rebase", None)).unwrap();
    append_history_updates(
        &mut storage,
        &[
            DocumentHistoryUpdate {
                id: "remote:pre".to_owned(),
                app_kind: "note".to_owned(),
                local_id: "loc-rebase".to_owned(),
                update_data: encode_base64(&pre_bytes),
                created_at: "2026-04-07T00:00:00.000Z".to_owned(),
                state: HistoryUpdateState::SettledTail {
                    origin: SettledTailOrigin::Remote,
                    rekey_count: 0,
                },
            },
            DocumentHistoryUpdate {
                id: "recovery:pre-seed".to_owned(),
                app_kind: "note".to_owned(),
                local_id: "loc-rebase".to_owned(),
                update_data: encode_base64(&pre_bytes),
                created_at: "2026-04-07T00:00:01.000Z".to_owned(),
                state: HistoryUpdateState::Outbox {
                    update_id: "33333333-3333-4333-8333-333333333333".to_owned(),
                    rekey_count: 0,
                    partial: Some(PartialVersionRange {
                        start_version_vector: empty_version_vector(),
                        end_version_vector: pre_vv,
                    }),
                },
            },
        ],
    )
    .unwrap();

    let mut rng = TestRng(89);
    let recovered = apply_peer_refusal_recovery(
        &mut storage,
        &mut rng,
        None,
        42,
        "user-1",
        "note",
        "loc-rebase",
        PeerRefusalKind::PeerOwned,
        &[DocumentPeerFrontier {
            peer_id: "10".to_owned(),
            committed_end_counter: 0,
        }],
        "2026-04-07T00:00:02.000Z",
    )
    .unwrap();
    assert!(recovered);

    let queued = list_queued_history_updates(&mut storage, "note", "loc-rebase").unwrap();
    assert_eq!(queued.len(), 1);
    assert!(queued[0].id.starts_with("outbox:"));
    assert!(
        !queued[0].id.starts_with("recovery:"),
        "rebased ops on freshly salted peer must never carry recoveryRepublish"
    );
    assert!(
        get_document(&mut storage, "note", "loc-rebase")
            .unwrap()
            .unwrap()
            .peer_salt
            .is_some()
    );
}
