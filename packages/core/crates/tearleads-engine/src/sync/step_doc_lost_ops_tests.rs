use loro::{ExportMode, LoroDoc};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{DocumentRecord, get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
    list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::verdicts::record_committed_seed_progress;

use crate::crdt::{
    decode_base64, encode_base64, encode_version_vector, export_full_history_snapshot,
    get_import_blob_metadata, list_version_vector_spans,
};
use crate::sync::step_doc_pull_dek::key_pin::tests::{make_test_exec, with_step_deps};
use crate::test_support::{TempTestDir, open_chacha_db, seed_document_stub};

use super::*;

fn new_doc(peer: u64, text: &str) -> LoroDoc {
    let doc = LoroDoc::new();
    doc.set_peer_id(peer).unwrap();
    doc.get_text("text").insert(0, text).unwrap();
    doc.commit();
    doc
}

fn append_text(doc: &LoroDoc, peer: u64, suffix: &str) {
    doc.set_peer_id(peer).unwrap();
    let t = doc.get_text("text");
    t.insert(t.len_unicode(), suffix).unwrap();
    doc.commit();
}

#[test]
fn update_log_regression_catches_rewind_and_divergence_without_false_positives() {
    assert!(is_update_log_regressed(2, Some("u2"), 1, Some("u1")));
    assert!(is_update_log_regressed(1, Some("u1"), 0, None));
    assert!(is_update_log_regressed(2, Some("u2"), 2, Some("u2-other")));

    assert!(!is_update_log_regressed(2, Some("u2"), 2, Some("u2")));
    assert!(!is_update_log_regressed(2, Some("u2"), 3, Some("u3")));
    assert!(!is_update_log_regressed(0, None, 0, None));
}

#[test]
fn regression_state_tracks_once_and_skips_backup_restored_docs() {
    let dir = TempTestDir::new("lost-ops-reg-state");
    let mut db = open_chacha_db(&dir, "reg.db", 0x61);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    record_committed_seed_progress(&mut db, "documents", "loc-1", "doc-1", "u1", "v1", "judge")
        .unwrap();
    // Bump stored progress to count = 2, id = u2.
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "document_sync_progress" SET through_update_count = 2, through_update_id = 'u2' WHERE local_id = 'loc-1'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();

    // Normal document detects final-page rewind to count = 1.
    let mut tracker = PullRegressionState::default();
    tracker
        .capture_before_page(&mut db, "documents", "loc-1", "doc-1")
        .unwrap();
    tracker.observe_final_page(1, Some("u1"));
    assert!(tracker.is_regressed());

    // Document restored from `.tbu` local backup follows server (no regression).
    let mut doc: DocumentRecord = get_document(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();
    doc.restored_from_backup = true;
    let _ = upsert_document(&mut db, &doc).unwrap();
    let mut backup_tracker = PullRegressionState::default();
    backup_tracker
        .capture_before_page(&mut db, "documents", "loc-1", "doc-1")
        .unwrap();
    backup_tracker.observe_final_page(1, Some("u1"));
    assert!(!backup_tracker.is_regressed());
}

#[test]
fn plan_lost_own_ops_relay_handles_simple_interleaved_and_concurrent_server_cases() {
    // 1) Simple restore: server has Alice's seed, live also has Alice's lost edit.
    let server = new_doc(10, "seed\n");
    let live = LoroDoc::new();
    live.import(&server.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    append_text(&live, 10, "lost\n");

    let relay = plan_lost_own_ops_relay(&live, &server, &[10])
        .unwrap()
        .expect("expected Alice's lost edit to be planned for relay");
    let meta = get_import_blob_metadata(&relay).unwrap();
    let spans = list_version_vector_spans(
        &meta.partial_start_version_vector,
        &meta.partial_end_version_vector,
    )
    .unwrap();
    assert_eq!(spans.len(), 1);
    assert_eq!(spans[0].peer_id, "10");
    server.import(&relay).unwrap();
    assert_eq!(server.get_text("text").to_string(), "seed\nlost\n");

    // Once server has all ops, nothing more to relay.
    assert!(
        plan_lost_own_ops_relay(&live, &server, &[10])
            .unwrap()
            .is_none()
    );

    // 2) Interleaved multi-writer restore: server has seed; restore dropped
    //    Alice(u2) -> Bob(u3, deps u2) -> Alice(u4, deps u3).
    //    Alice must relay ONLY u2 (never Bob's u3 and never u4 whose dep u3 is
    //    uncommitted); once Bob relays u3, Alice relays u4 and both converge.
    let server2 = new_doc(10, "seed\n");
    let live_alice = LoroDoc::new();
    live_alice
        .import(&server2.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    append_text(&live_alice, 10, "a2\n");
    append_text(&live_alice, 20, "b3\n");
    append_text(&live_alice, 10, "a4\n");

    // Bob's device only holds seed + a2 + b3.
    let live_bob = LoroDoc::new();
    live_bob
        .import(&server2.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    // Before Alice relays a2, Bob cannot relay b3 (depends on uncommitted a2).
    let alice_step1 = plan_lost_own_ops_relay(&live_alice, &server2, &[10])
        .unwrap()
        .expect("Alice relays a2 prefix");
    server2.import(&alice_step1).unwrap();
    assert_eq!(server2.get_text("text").to_string(), "seed\na2\n");

    // Server still lacks b3 so Alice cannot relay a4 yet.
    assert!(
        plan_lost_own_ops_relay(&live_alice, &server2, &[10])
            .unwrap()
            .is_none()
    );

    // Bob syncs and relays b3 onto server2 (deps a2 now satisfied!).
    live_bob
        .import(&live_alice.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    let bob_step = plan_lost_own_ops_relay(&live_bob, &server2, &[20])
        .unwrap()
        .expect("Bob relays b3 once a2 landed");
    server2.import(&bob_step).unwrap();
    assert_eq!(server2.get_text("text").to_string(), "seed\na2\nb3\n");

    // Now Alice can relay a4!
    let alice_step2 = plan_lost_own_ops_relay(&live_alice, &server2, &[10])
        .unwrap()
        .expect("Alice relays a4 once b3 landed");
    server2.import(&alice_step2).unwrap();
    assert_eq!(server2.get_text("text").to_string(), "seed\na2\nb3\na4\n");

    // 3) Server received a concurrent Carol op (peer 30) not yet in `live`:
    //    planning must still safely relay Alice's independent missing op without
    //    failing on unknown peer-30 counters.
    let server3 = new_doc(10, "seed\n");
    let live3 = LoroDoc::new();
    live3
        .import(&server3.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    append_text(&live3, 10, "alice-lost\n");
    append_text(&server3, 30, "carol-new\n");
    let relay3 = plan_lost_own_ops_relay(&live3, &server3, &[10])
        .unwrap()
        .expect("Alice relays even when server has concurrent Carol ops");
    server3.import(&relay3).unwrap();
    let merged = server3.get_text("text").to_string();
    assert!(merged.contains("alice-lost"));
    assert!(merged.contains("carol-new"));
}

#[test]
fn queue_lost_own_ops_relay_preserves_committed_version_and_skips_when_queued() {
    let dir = TempTestDir::new("lost-ops-queue");
    let mut db = open_chacha_db(&dir, "queue.db", 0x62);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");

    let mut exec = make_test_exec();
    let peer = exec
        .peer_id_for_document(&mut db, "documents", "loc-1")
        .unwrap();
    let server = new_doc(peer, "seed\n");
    let live = LoroDoc::new();
    live.import(&server.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    append_text(&live, peer, "lost\n");

    let full_vv = encode_version_vector(&live);
    let snap_b64 = encode_base64(&export_full_history_snapshot(&live).unwrap());
    let now = "2026-04-01T00:00:00.000Z";
    assert!(
        save_history_checkpoint_cas(
            &mut db,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".into(),
                local_id: "loc-1".into(),
                snapshot: snap_b64,
                end_version_vector: full_vv.clone(),
                revision: "rev-1".into(),
                updated_at: now.into(),
            },
            None,
        )
        .unwrap()
    );
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET committed_version = ?1, snapshot_end_version = ?1 WHERE local_id = 'loc-1'"#
                .to_owned(),
            bindings: vec![SqlValue::Text(full_vv.clone())],
        })
        .unwrap();

    // First reconcile queues one outbox relay update and preserves committed_version.
    let queued = with_step_deps(&mut exec, &mut db, |deps| {
        queue_lost_own_ops_relay(deps, "documents", "loc-1", &server).unwrap()
    });
    assert!(queued);
    let doc_after = get_document(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(
        doc_after.committed_version.as_deref(),
        Some(full_vv.as_str())
    );
    let rows = list_queued_history_updates(&mut db, "documents", "loc-1").unwrap();
    assert_eq!(rows.len(), 1);
    server
        .import(&decode_base64(&rows[0].update_data).unwrap())
        .unwrap();
    assert_eq!(server.get_text("text").to_string(), "seed\nlost\n");

    // Second call skips because an update is already queued.
    let queued_again = with_step_deps(&mut exec, &mut db, |deps| {
        queue_lost_own_ops_relay(deps, "documents", "loc-1", &server).unwrap()
    });
    assert!(!queued_again);

    // Local settled tail from a prior peer is also included by `collect_own_peers`.
    let old_b64 = encode_base64(
        &new_doc(999, "from-prior-peer\n")
            .export(ExportMode::all_updates())
            .unwrap(),
    );
    let settled_local = HistoryUpdateState::SettledTail {
        origin: SettledTailOrigin::Local,
        rekey_count: 0,
    };
    let tail = [DocumentHistoryUpdate {
        id: "local-old-1".into(),
        app_kind: "documents".into(),
        local_id: "loc-1".into(),
        update_data: old_b64,
        created_at: now.into(),
        state: settled_local,
    }];
    let own = collect_own_peers(peer, &tail);
    assert!(own.contains(&peer) && own.contains(&999));
}
