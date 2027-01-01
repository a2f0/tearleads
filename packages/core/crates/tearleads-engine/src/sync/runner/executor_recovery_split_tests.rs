#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    HistoryUpdateState, PartialVersionRange, SettledTailOrigin, append_history_updates,
    list_queued_history_updates,
};

use crate::crdt::document_shape::set_document_text;
use crate::crdt::{
    create_document_with_peer_id, empty_version_vector, encode_version_vector,
    export_updates_since, import_updates,
};
use crate::sync::document_sync_wire::DocumentPeerFrontier;
use crate::sync::peer_rebase::PeerRefusalKind;
use crate::sync::runner::executor_doc_pull::PeerRefusalRecoveryInput;
use crate::sync::runner::fixtures::{
    history_row, migrated_storage, note_record, recover_refused_push, typed_note,
};
use crate::sync::tail_settlement::extract_update_peer_ids;

impl<'a> PeerRefusalRecoveryInput<'a> {
    pub(in crate::sync) const fn for_test(
        local_id: &'a str,
        kind: PeerRefusalKind,
        frontiers: &'a [DocumentPeerFrontier],
        now_iso: &'a str,
    ) -> Self {
        Self {
            runtime_peer_seed: None,
            base_peer_id: 42,
            user_id: "user-1",
            app_kind: "note",
            local_id,
            kind,
            frontiers,
            signer: None,
            now_iso,
        }
    }
}

fn peer_edit_on(peer: u64, base: &[&[u8]], since: &str, text: &str) -> (Vec<u8>, String) {
    let doc = create_document_with_peer_id(peer).unwrap();
    import_updates(&doc, base).unwrap();
    set_document_text(&doc, text).unwrap();
    let bytes = export_updates_since(&doc, Some(since)).unwrap();
    (bytes, encode_version_vector(&doc))
}

fn outbox_state(update_id: &str, start: &str, end: &str) -> HistoryUpdateState {
    HistoryUpdateState::Outbox {
        update_id: update_id.to_owned(),
        rekey_count: 0,
        partial: Some(PartialVersionRange {
            start_version_vector: start.to_owned(),
            end_version_vector: end.to_owned(),
        }),
    }
}

fn queued_local_state(update_id: &str, start: &str, end: &str) -> HistoryUpdateState {
    HistoryUpdateState::QueuedLocal {
        update_id: update_id.to_owned(),
        rekey_count: 0,
        partial: Some(PartialVersionRange {
            start_version_vector: start.to_owned(),
            end_version_vector: end.to_owned(),
        }),
    }
}

#[test]
fn peer_relay_recovery_splits_recovery_and_live_peers() {
    let mut storage = migrated_storage();

    let pre_doc = typed_note(10, "Pre-1");
    let pre1_bytes = export_updates_since(&pre_doc, None).unwrap();
    let pre1_vv = encode_version_vector(&pre_doc);
    set_document_text(&pre_doc, "Pre-1 + Pre-2").unwrap();
    let pre2_bytes = export_updates_since(&pre_doc, Some(&pre1_vv)).unwrap();
    let pre2_vv = encode_version_vector(&pre_doc);

    let (live_bytes, live_vv) =
        peer_edit_on(42, &[&pre1_bytes, &pre2_bytes], &pre2_vv, "Pre + live");
    // Post-purge sibling peer 77 committed on the server (not in any `recovery:` row).
    let (sib_bytes, _) = peer_edit_on(77, &[&pre1_bytes], &pre1_vv, "Pre + sib");
    let committed_doc = create_document_with_peer_id(99).unwrap();
    import_updates(&committed_doc, &[&pre1_bytes, &sib_bytes]).unwrap();
    let committed_vv = encode_version_vector(&committed_doc);

    let _ = upsert_document(
        &mut storage,
        &note_record("loc-split", "doc-loc-split", Some(&committed_vv)),
    )
    .unwrap();
    let remote = HistoryUpdateState::SettledTail {
        origin: SettledTailOrigin::Remote,
        rekey_count: 0,
    };
    let rows = [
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
            remote.clone(),
        ),
        history_row(
            "remote:sib",
            "loc-split",
            &sib_bytes,
            "2026-04-07T00:00:00.750Z",
            remote,
        ),
        history_row(
            "recovery:pre-seed",
            "loc-split",
            &pre2_bytes,
            "2026-04-07T00:00:01.000Z",
            outbox_state("11111111-1111-4111-8111-111111111111", &pre1_vv, &pre2_vv),
        ),
        history_row(
            "local:live-1",
            "loc-split",
            &live_bytes,
            "2026-04-07T00:00:02.000Z",
            queued_local_state("22222222-2222-4222-8222-222222222222", &pre2_vv, &live_vv),
        ),
    ];
    append_history_updates(&mut storage, &rows).unwrap();

    let recovered = recover_refused_push(
        &mut storage,
        88,
        "loc-split",
        PeerRefusalKind::DependencyUncommitted,
        &["10", "77"],
        "2026-04-07T00:00:03.000Z",
    );
    assert!(recovered);

    let queued = list_queued_history_updates(&mut storage, "note", "loc-split").unwrap();
    assert_eq!(
        queued.len(),
        2,
        "recovery and live peers must emit separate rows"
    );
    assert!(queued[0].id.starts_with("recovery:"));
    assert_eq!(extract_update_peer_ids(&queued[0].update_data), vec!["10"]);
    assert!(queued[1].id.starts_with("outbox:") && !queued[1].id.starts_with("recovery:"));
    assert_eq!(
        extract_update_peer_ids(&queued[1].update_data),
        vec!["42", "77"]
    );
}

#[test]
fn peer_rebase_splits_unrefused_recovery_peers_from_rebased_fresh_peer() {
    let mut storage = migrated_storage();

    // Two independent pre-purge peers (10 and 11) carried in one `recovery:` row.
    // Peer 10 is refused (`PeerOwned` at 0) and rebased onto a fresh salted peer,
    // while unrefused pre-purge peer 11 stays in a `recovery:` row.
    let pre10 = typed_note(10, "Peer10");
    let pre10_bytes = export_updates_since(&pre10, None).unwrap();

    let pre11 = typed_note(11, "Peer11");
    let pre11_bytes = export_updates_since(&pre11, None).unwrap();

    let combined = create_document_with_peer_id(99).unwrap();
    import_updates(&combined, &[&pre10_bytes, &pre11_bytes]).unwrap();
    let combined_bytes = export_updates_since(&combined, None).unwrap();
    let combined_vv = encode_version_vector(&combined);

    let _ = upsert_document(
        &mut storage,
        &note_record("loc-rebase", "doc-loc-rebase", None),
    )
    .unwrap();
    append_history_updates(
        &mut storage,
        &[
            history_row(
                "remote:combined",
                "loc-rebase",
                &combined_bytes,
                "2026-04-07T00:00:00.000Z",
                HistoryUpdateState::SettledTail {
                    origin: SettledTailOrigin::Remote,
                    rekey_count: 0,
                },
            ),
            history_row(
                "recovery:pre-seed",
                "loc-rebase",
                &combined_bytes,
                "2026-04-07T00:00:01.000Z",
                HistoryUpdateState::Outbox {
                    update_id: "33333333-3333-4333-8333-333333333333".to_owned(),
                    rekey_count: 0,
                    partial: Some(PartialVersionRange {
                        start_version_vector: empty_version_vector(),
                        end_version_vector: combined_vv,
                    }),
                },
            ),
        ],
    )
    .unwrap();

    let recovered = recover_refused_push(
        &mut storage,
        89,
        "loc-rebase",
        PeerRefusalKind::PeerOwned,
        &["10"],
        "2026-04-07T00:00:02.000Z",
    );
    assert!(recovered);

    let queued = list_queued_history_updates(&mut storage, "note", "loc-rebase").unwrap();
    assert_eq!(
        queued.len(),
        2,
        "kept pre-purge peer and rebased fresh peer must split"
    );
    assert!(queued[0].id.starts_with("recovery:"));
    assert_eq!(extract_update_peer_ids(&queued[0].update_data), vec!["11"]);
    assert!(queued[1].id.starts_with("outbox:"));
    assert!(!queued[1].id.starts_with("recovery:"));
    let rebased_peers = extract_update_peer_ids(&queued[1].update_data);
    assert_eq!(rebased_peers.len(), 1);
    assert_ne!(rebased_peers[0], "10");
    assert_ne!(rebased_peers[0], "11");
    assert!(
        get_document(&mut storage, "note", "loc-rebase")
            .unwrap()
            .unwrap()
            .peer_salt
            .is_some()
    );
}
