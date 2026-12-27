use loro::{ExportMode, LoroDoc};
use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::documents::{get_document, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
    append_history_updates, list_history_tail_updates, list_queued_history_updates,
    save_history_checkpoint_cas,
};
use tearleads_client::repos::verdicts::{
    get_document_sync_progress, record_committed_seed_progress, set_document_reconcile_lost_ops,
};

use crate::crdt::{
    decode_base64, encode_base64, encode_version_vector, export_full_history_snapshot,
    export_updates_since, get_import_blob_metadata, list_version_vector_spans,
};
use crate::sync::step_doc_pull_dek::key_pin::tests::{make_test_exec, with_step_deps};
use crate::sync::tail_settlement::{TailCompactionOutcome, compact_deferred_tail_cas};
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

fn save_doc_checkpoint<S: StoragePort + ?Sized>(
    db: &mut S,
    doc: &LoroDoc,
    revision: &str,
    now: &str,
) -> String {
    let vv = encode_version_vector(doc);
    let snap = encode_base64(&export_full_history_snapshot(doc).unwrap());
    assert!(
        save_history_checkpoint_cas(
            db,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".into(),
                local_id: "loc-1".into(),
                snapshot: snap,
                end_version_vector: vv.clone(),
                revision: revision.into(),
                updated_at: now.into(),
            },
            None,
        )
        .unwrap()
    );
    vv
}

fn pull_page(
    count: i64,
    id: Option<&str>,
    has_more: bool,
    processed_cursor_missing: bool,
) -> DocumentSyncPullPageWire {
    DocumentSyncPullPageWire {
        has_more,
        next_cursor: has_more.then(|| "cur-1".to_owned()),
        processed_cursor_missing,
        through_update_count: count,
        through_update_id: id.map(str::to_owned),
    }
}

#[test]
fn should_mark_reconcile_catches_missing_cursor_and_rewind_without_false_positives() {
    let dir = TempTestDir::new("lost-ops-mark");
    let mut db = open_chacha_db(&dir, "mark.db", 0x61);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    record_committed_seed_progress(&mut db, "documents", "loc-1", "doc-1", "u1", "v1", "judge")
        .unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "document_sync_progress" SET through_update_count = 2, through_update_id = 'u2' WHERE local_id = 'loc-1'"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let prev = get_document_sync_progress(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();

    // Missing processed cursor triggers even when later commits pushed count above 2 (e.g. 2 -> 1 -> 4).
    assert!(should_mark_reconcile_lost_ops(
        false,
        Some(&prev),
        "doc-1",
        &pull_page(4, Some("u4"), false, true),
        true,
        true,
        true,
    ));
    // Rewound count or diverged ID at same count triggers on final complete page.
    assert!(should_mark_reconcile_lost_ops(
        false,
        Some(&prev),
        "doc-1",
        &pull_page(1, Some("u1"), false, false),
        true,
        false,
        true,
    ));
    assert!(should_mark_reconcile_lost_ops(
        false,
        Some(&prev),
        "doc-1",
        &pull_page(2, Some("u2-other"), false, false),
        true,
        false,
        true,
    ));
    // Intermediate `has_more` page without missing cursor does not false-trigger.
    assert!(!should_mark_reconcile_lost_ops(
        false,
        Some(&prev),
        "doc-1",
        &pull_page(1, Some("u1"), true, false),
        true,
        false,
        true,
    ));
    // Normal monotonic advance does not trigger.
    assert!(!should_mark_reconcile_lost_ops(
        false,
        Some(&prev),
        "doc-1",
        &pull_page(3, Some("u3"), false, false),
        true,
        true,
        true,
    ));
    // `.tbu` backup-restored doc follows server (`backup.checkpoint`).
    assert!(!should_mark_reconcile_lost_ops(
        true,
        Some(&prev),
        "doc-1",
        &pull_page(1, Some("u1"), false, true),
        true,
        true,
        true,
    ));
}

#[test]
fn plan_lost_own_ops_relay_handles_simple_interleaved_and_concurrent_server_cases() {
    // 1) Simple restore: server has Alice's seed, live also has Alice's lost edit.
    let server = new_doc(10, "seed\n");
    let live = LoroDoc::new();
    live.import(&server.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    append_text(&live, 10, "lost\n");

    let LostOwnOpsPlan::Relay {
        update_bytes: relay,
        has_more_blocked_own_ops: false,
    } = plan_lost_own_ops_relay(&live, &server, &[10]).unwrap()
    else {
        panic!("expected complete Relay for Alice's lost edit");
    };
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
    assert_eq!(
        plan_lost_own_ops_relay(&live, &server, &[10]).unwrap(),
        LostOwnOpsPlan::AllSynced
    );

    // 2) Interleaved multi-writer restore `a2 -> b3 -> a4`:
    //    Bob waiting first returns `WaitingOnDependencies`; Alice relays `a2`
    //    with `has_more_blocked_own_ops = true`; Bob relays `b3`; Alice relays `a4`.
    let server2 = new_doc(10, "seed\n");
    let live_alice = LoroDoc::new();
    live_alice
        .import(&server2.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    append_text(&live_alice, 10, "a2\n");
    append_text(&live_alice, 20, "b3\n");
    append_text(&live_alice, 10, "a4\n");

    let live_bob = LoroDoc::new();
    live_bob
        .import(&live_alice.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    assert_eq!(
        plan_lost_own_ops_relay(&live_bob, &server2, &[20]).unwrap(),
        LostOwnOpsPlan::WaitingOnDependencies
    );

    let LostOwnOpsPlan::Relay {
        update_bytes: alice_a2,
        has_more_blocked_own_ops: true,
    } = plan_lost_own_ops_relay(&live_alice, &server2, &[10]).unwrap()
    else {
        panic!("expected partial Relay for a2 with a4 still blocked");
    };
    server2.import(&alice_a2).unwrap();
    assert_eq!(server2.get_text("text").to_string(), "seed\na2\n");
    assert_eq!(
        plan_lost_own_ops_relay(&live_alice, &server2, &[10]).unwrap(),
        LostOwnOpsPlan::WaitingOnDependencies
    );

    let LostOwnOpsPlan::Relay {
        update_bytes: bob_b3,
        has_more_blocked_own_ops: false,
    } = plan_lost_own_ops_relay(&live_bob, &server2, &[20]).unwrap()
    else {
        panic!("expected complete Relay for b3 once a2 landed");
    };
    server2.import(&bob_b3).unwrap();

    let LostOwnOpsPlan::Relay {
        update_bytes: alice_a4,
        has_more_blocked_own_ops: false,
    } = plan_lost_own_ops_relay(&live_alice, &server2, &[10]).unwrap()
    else {
        panic!("expected complete Relay for a4 once b3 landed");
    };
    server2.import(&alice_a4).unwrap();
    assert_eq!(server2.get_text("text").to_string(), "seed\na2\nb3\na4\n");

    // 3) Server received a concurrent Carol op (peer 30) not yet in `live`.
    let server3 = new_doc(10, "seed\n");
    let live3 = LoroDoc::new();
    live3
        .import(&server3.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    append_text(&live3, 10, "alice-lost\n");
    append_text(&server3, 30, "carol-new\n");
    let LostOwnOpsPlan::Relay {
        update_bytes: relay3,
        has_more_blocked_own_ops: false,
    } = plan_lost_own_ops_relay(&live3, &server3, &[10]).unwrap()
    else {
        panic!("expected Relay even when server has concurrent Carol ops");
    };
    server3.import(&relay3).unwrap();
    let merged = server3.get_text("text").to_string();
    assert!(merged.contains("alice-lost") && merged.contains("carol-new"));
}

#[test]
fn durable_reconcile_marker_persists_across_incomplete_wait_and_partial_relay() {
    let dir = TempTestDir::new("lost-ops-durable");
    let mut db = open_chacha_db(&dir, "queue.db", 0x62);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    record_committed_seed_progress(&mut db, "documents", "loc-1", "doc-1", "u1", "v1", "judge")
        .unwrap();
    set_document_reconcile_lost_ops(&mut db, "documents", "loc-1", "doc-1", true).unwrap();

    let mut exec = make_test_exec();
    let peer = exec
        .peer_id_for_document(&mut db, "documents", "loc-1")
        .unwrap();
    let server = new_doc(peer, "seed\n");
    let live = LoroDoc::new();
    live.import(&server.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    append_text(&live, peer, "a2\n");
    append_text(&live, 999, "b3\n");
    append_text(&live, peer, "a4\n");

    let now = "2026-04-01T00:00:00.000Z";
    let full_vv = save_doc_checkpoint(&mut db, &live, "rev-1", now);
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET committed_version = ?1, snapshot_end_version = ?1 WHERE local_id = 'loc-1'"#
                .to_owned(),
            bindings: vec![SqlValue::Text(full_vv.clone())],
        })
        .unwrap();

    // Partial relay of `a2` queues an outbox row, preserves committed_version,
    // and KEEPS `reconcile_lost_ops == true` because `a4` still awaits `b3`.
    let queued = with_step_deps(&mut exec, &mut db, |deps| {
        apply_lost_own_ops_plan(deps, "documents", "loc-1", "doc-1", &server).unwrap()
    });
    assert!(queued);
    assert!(
        get_document_sync_progress(&mut db, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .reconcile_lost_ops
    );
    assert_eq!(
        get_document(&mut db, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .committed_version
            .as_deref(),
        Some(full_vv.as_str())
    );
    let rows = list_queued_history_updates(&mut db, "documents", "loc-1").unwrap();
    assert_eq!(rows.len(), 1);
    server
        .import(&decode_base64(&rows[0].update_data).unwrap())
        .unwrap();
    assert_eq!(server.get_text("text").to_string(), "seed\na2\n");

    // Simulate `a2` settling and `b3` arriving on server: clear outbox row, import live's b3.
    let _ = db
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_history_updates" WHERE local_id = 'loc-1'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    // Before b3 lands, WaitingOnDependencies keeps `reconcile_lost_ops == true`.
    assert!(!with_step_deps(&mut exec, &mut db, |deps| {
        apply_lost_own_ops_plan(deps, "documents", "loc-1", "doc-1", &server).unwrap()
    }));
    assert!(
        get_document_sync_progress(&mut db, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .reconcile_lost_ops
    );

    // Once server has all ops (`live`), AllSynced clears `reconcile_lost_ops = false`.
    assert!(!with_step_deps(&mut exec, &mut db, |deps| {
        apply_lost_own_ops_plan(deps, "documents", "loc-1", "doc-1", &live).unwrap()
    }));
    assert!(
        !get_document_sync_progress(&mut db, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .reconcile_lost_ops
    );
}

#[test]
fn persisted_own_peers_survive_compaction_and_peer_salt_rotation_for_relay() {
    let dir = TempTestDir::new("lost-ops-peer-rotation");
    let mut db = open_chacha_db(&dir, "rotate.db", 0x63);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    record_committed_seed_progress(&mut db, "documents", "loc-1", "doc-1", "u1", "v1", "judge")
        .unwrap();
    let mut exec = make_test_exec();
    let peer_a = exec
        .peer_id_for_document(&mut db, "documents", "loc-1")
        .unwrap();
    let now = "2026-04-01T00:00:00.000Z";

    // Seed remote baseline + local edit authored under `peer_a` as SettledTail { Local }.
    let server = new_doc(777, "seed\n");
    let live = LoroDoc::new();
    live.import(&server.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    let seed_vv = save_doc_checkpoint(&mut db, &server, "rev-0", now);
    append_text(&live, peer_a, "from-seed-a\n");
    let edit_a_bytes = export_updates_since(&live, Some(&seed_vv)).unwrap();
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "local-a-1".into(),
            app_kind: "documents".into(),
            local_id: "loc-1".into(),
            update_data: encode_base64(&edit_a_bytes),
            created_at: now.into(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Local,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    // Compaction deletes `SettledTail { Local }` rows while persisting `peer_a`
    // in `document_sync_progress.own_peer_ids`.
    assert!(matches!(
        compact_deferred_tail_cas(&mut db, "documents", "loc-1", peer_a, "rev-1", now).unwrap(),
        TailCompactionOutcome::Compacted { .. }
    ));
    assert_eq!(
        list_history_tail_updates(&mut db, "documents", "loc-1")
            .unwrap()
            .len(),
        0
    );
    let prog = get_document_sync_progress(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(prog.own_peer_ids, vec![peer_a.to_string()]);

    // Rotate `peer_salt` (simulating rebase or second tab/seed B): current peer changes!
    let mut doc_row = get_document(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();
    doc_row.peer_salt = Some("rotated-salt-b".into());
    let _ = upsert_document(&mut db, &doc_row).unwrap();
    let peer_b = exec
        .peer_id_for_document(&mut db, "documents", "loc-1")
        .unwrap();
    assert_ne!(peer_a, peer_b);

    set_document_reconcile_lost_ops(&mut db, "documents", "loc-1", "doc-1", true).unwrap();
    let queued = with_step_deps(&mut exec, &mut db, |deps| {
        apply_lost_own_ops_plan(deps, "documents", "loc-1", "doc-1", &server).unwrap()
    });
    assert!(queued);
    assert!(
        !get_document_sync_progress(&mut db, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .reconcile_lost_ops
    );
    let rows = list_queued_history_updates(&mut db, "documents", "loc-1").unwrap();
    assert_eq!(rows.len(), 1);
    server
        .import(&decode_base64(&rows[0].update_data).unwrap())
        .unwrap();
    assert_eq!(server.get_text("text").to_string(), "seed\nfrom-seed-a\n");
}

#[test]
fn read_only_device_with_no_own_ops_clears_reconcile_marker() {
    let dir = TempTestDir::new("lost-ops-readonly");
    let mut db = open_chacha_db(&dir, "readonly.db", 0x64);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    record_committed_seed_progress(&mut db, "documents", "loc-1", "doc-1", "u1", "v1", "judge")
        .unwrap();
    set_document_reconcile_lost_ops(&mut db, "documents", "loc-1", "doc-1", true).unwrap();

    // Document holds only remote peer 777's ops; this reader has zero own-peer ops.
    let remote = new_doc(777, "remote-only\n");
    let _ = save_doc_checkpoint(&mut db, &remote, "rev-0", "2026-04-01T00:00:00.000Z");

    let mut exec = make_test_exec();
    let mut machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    machine.doc_projection = Some(json!({ "effectiveAccessLevel": "read" }));
    machine.outgoing = OutgoingWrites::ReadOnly;
    let started = with_step_deps(&mut exec, &mut db, |deps| {
        machine.try_start_lost_own_ops_reconcile(deps).unwrap()
    });
    assert!(!started);
    assert!(
        !get_document_sync_progress(&mut db, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .reconcile_lost_ops
    );
}
