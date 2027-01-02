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
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc_fixtures::{lane_in, with_step_deps};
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

fn open_seeded_db(name: &str, seed: u8) -> (TempTestDir, tearleads_sqlite::NativeSqliteConnection) {
    let dir = TempTestDir::new(name);
    let mut db = open_chacha_db(&dir, "test.db", seed);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    record_committed_seed_progress(&mut db, "documents", "loc-1", "doc-1", "u1", "v1", "judge")
        .unwrap();
    (dir, db)
}

fn clone_doc(src: &LoroDoc) -> LoroDoc {
    let doc = LoroDoc::new();
    doc.import(&src.export(ExportMode::Snapshot).unwrap())
        .unwrap();
    doc
}

fn reconcile_flag<S: StoragePort + ?Sized>(db: &mut S) -> bool {
    get_document_sync_progress(db, "documents", "loc-1")
        .unwrap()
        .unwrap()
        .reconcile_lost_ops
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
        committed_version_vector: None,
        through_update_count: count,
        through_update_id: id.map(str::to_owned),
    }
}

#[test]
fn should_mark_reconcile_catches_missing_cursor_and_rewind_without_false_positives() {
    let (_dir, mut db) = open_seeded_db("lost-ops-mark", 0x61);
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

    for (expected, backup, page, sent_cursor) in [
        (true, false, pull_page(4, Some("u4"), false, true), true),
        (true, false, pull_page(1, Some("u1"), false, false), false),
        (
            true,
            false,
            pull_page(2, Some("u2-other"), false, false),
            false,
        ),
        (false, false, pull_page(1, Some("u1"), true, false), false),
        (false, false, pull_page(3, Some("u3"), false, false), true),
        (false, true, pull_page(1, Some("u1"), false, true), true),
    ] {
        assert_eq!(
            should_mark_reconcile_lost_ops(
                backup,
                Some(&prev),
                "doc-1",
                &page,
                true,
                sent_cursor,
                true
            ),
            expected
        );
    }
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
    } = plan_lost_own_ops_relay(&live, &server.oplog_vv(), &[10]).unwrap()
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
        plan_lost_own_ops_relay(&live, &server.oplog_vv(), &[10]).unwrap(),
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
        plan_lost_own_ops_relay(&live_bob, &server2.oplog_vv(), &[20]).unwrap(),
        LostOwnOpsPlan::WaitingOnDependencies
    );

    let LostOwnOpsPlan::Relay {
        update_bytes: alice_a2,
        has_more_blocked_own_ops: true,
    } = plan_lost_own_ops_relay(&live_alice, &server2.oplog_vv(), &[10]).unwrap()
    else {
        panic!("expected partial Relay for a2 with a4 still blocked");
    };
    server2.import(&alice_a2).unwrap();
    assert_eq!(server2.get_text("text").to_string(), "seed\na2\n");
    assert_eq!(
        plan_lost_own_ops_relay(&live_alice, &server2.oplog_vv(), &[10]).unwrap(),
        LostOwnOpsPlan::WaitingOnDependencies
    );

    let LostOwnOpsPlan::Relay {
        update_bytes: bob_b3,
        has_more_blocked_own_ops: false,
    } = plan_lost_own_ops_relay(&live_bob, &server2.oplog_vv(), &[20]).unwrap()
    else {
        panic!("expected complete Relay for b3 once a2 landed");
    };
    server2.import(&bob_b3).unwrap();

    let LostOwnOpsPlan::Relay {
        update_bytes: alice_a4,
        has_more_blocked_own_ops: false,
    } = plan_lost_own_ops_relay(&live_alice, &server2.oplog_vv(), &[10]).unwrap()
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
    } = plan_lost_own_ops_relay(&live3, &server3.oplog_vv(), &[10]).unwrap()
    else {
        panic!("expected Relay even when server has concurrent Carol ops");
    };
    server3.import(&relay3).unwrap();
    let merged = server3.get_text("text").to_string();
    assert!(merged.contains("alice-lost") && merged.contains("carol-new"));
}

/// The lane, and the peer that it edits the note as.
fn lane_and_peer(db: &mut impl StoragePort) -> (DefaultSyncLaneExecutor, u64) {
    let exec = lane_in("org-1", "documents");
    let peer = exec.peer_id_for_document(db, "documents", "loc-1").unwrap();
    (exec, peer)
}

#[test]
fn durable_reconcile_marker_persists_across_incomplete_wait_and_partial_relay() {
    let (_dir, mut db) = open_seeded_db("lost-ops-durable", 0x62);
    set_document_reconcile_lost_ops(&mut db, "documents", "loc-1", "doc-1", true).unwrap();

    let (mut exec, peer) = lane_and_peer(&mut db);
    let server = new_doc(peer, "seed\n");
    let live = clone_doc(&server);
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
    assert!(with_step_deps(&mut exec, &mut db, |deps| {
        apply_lost_own_ops_plan(deps, "documents", "loc-1", "doc-1", &server.oplog_vv()).unwrap()
    }));
    assert!(reconcile_flag(&mut db));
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

    // Simulate `a2` settling before `b3` lands: WaitingOnDependencies keeps flag armed.
    let _ = db
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_history_updates" WHERE local_id = 'loc-1'"#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    assert!(!with_step_deps(&mut exec, &mut db, |deps| {
        apply_lost_own_ops_plan(deps, "documents", "loc-1", "doc-1", &server.oplog_vv()).unwrap()
    }));
    assert!(reconcile_flag(&mut db));

    // Once server has all ops (`live`), AllSynced clears `reconcile_lost_ops = false`.
    assert!(!with_step_deps(&mut exec, &mut db, |deps| {
        apply_lost_own_ops_plan(deps, "documents", "loc-1", "doc-1", &live.oplog_vv()).unwrap()
    }));
    assert!(!reconcile_flag(&mut db));
}

#[test]
fn persisted_own_peers_survive_compaction_and_peer_salt_rotation_for_relay() {
    let (_dir, mut db) = open_seeded_db("lost-ops-peer-rotation", 0x63);
    let (mut exec, peer_a) = lane_and_peer(&mut db);
    let now = "2026-04-01T00:00:00.000Z";

    let server = new_doc(777, "seed\n");
    let live = clone_doc(&server);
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

    // Compaction deletes `SettledTail { Local }` rows while persisting `peer_a`.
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
    assert_eq!(
        get_document_sync_progress(&mut db, "documents", "loc-1")
            .unwrap()
            .unwrap()
            .own_peer_ids,
        vec![peer_a.to_string()]
    );

    // Rotate `peer_salt` (rebase or second tab/seed B): current peer changes.
    let mut doc_row = get_document(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();
    doc_row.peer_salt = Some("rotated-salt-b".into());
    let _ = upsert_document(&mut db, &doc_row).unwrap();
    assert_ne!(
        peer_a,
        exec.peer_id_for_document(&mut db, "documents", "loc-1")
            .unwrap()
    );

    set_document_reconcile_lost_ops(&mut db, "documents", "loc-1", "doc-1", true).unwrap();
    assert!(with_step_deps(&mut exec, &mut db, |deps| {
        apply_lost_own_ops_plan(deps, "documents", "loc-1", "doc-1", &server.oplog_vv()).unwrap()
    }));
    assert!(!reconcile_flag(&mut db));
    let rows = list_queued_history_updates(&mut db, "documents", "loc-1").unwrap();
    assert_eq!(rows.len(), 1);
    server
        .import(&decode_base64(&rows[0].update_data).unwrap())
        .unwrap();
    assert_eq!(server.get_text("text").to_string(), "seed\nfrom-seed-a\n");
}

#[test]
fn read_only_device_with_no_own_ops_clears_reconcile_marker() {
    let (_dir, mut db) = open_seeded_db("lost-ops-readonly", 0x64);
    set_document_reconcile_lost_ops(&mut db, "documents", "loc-1", "doc-1", true).unwrap();

    let remote = new_doc(777, "remote-only\n");
    let _ = save_doc_checkpoint(&mut db, &remote, "rev-0", "2026-04-01T00:00:00.000Z");

    let mut exec = lane_in("org-1", "documents");
    let mut machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    machine.doc_projection = Some(json!({ "effectiveAccessLevel": "read" }));
    machine.outgoing = OutgoingWrites::ReadOnly;
    assert!(!with_step_deps(&mut exec, &mut db, |deps| {
        machine
            .try_start_lost_own_ops_reconcile(deps, None)
            .unwrap()
    }));
    assert!(!reconcile_flag(&mut db));
}

#[test]
fn inline_and_fallback_committed_frontier_reconcile_transitions() {
    let (_dir, mut db) = open_seeded_db("lost-ops-frontier", 0x65);
    let (mut exec, peer) = lane_and_peer(&mut db);
    let server = new_doc(peer, "seed\n");
    let live = clone_doc(&server);
    append_text(&live, peer, "lost\n");
    let _ = save_doc_checkpoint(&mut db, &live, "rev-0", "2026-04-01T00:00:00.000Z");

    let writable_proj = json!({
        "documentManifest": {
            "state": { "organizationId": "org-1", "linkedContainerIds": ["c-1"] }
        },
        "authorizingContainerPaths": [{
            "path": [{
                "manifestHash": "mh-1",
                "state": {
                    "containerId": "c-1",
                    "organizationId": "org-1",
                    "epoch": 1,
                    "previousManifestHash": null,
                    "parentContainerId": null,
                    "parentManifestHash": null,
                    "systemSlot": null,
                    "directGrants": [{ "subjectType": "user", "subjectId": "u-1", "accessLevel": "write" }]
                }
            }]
        }]
    });

    // 1) Fallback path: when `pulled_server_vv` is `None`, launches one
    //    `fetch_committed_frontier` pull (NOT raw full-history replay).
    set_document_reconcile_lost_ops(&mut db, "documents", "loc-1", "doc-1", true).unwrap();
    let mut fallback = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    fallback.doc_projection = Some(writable_proj.clone());
    fallback.outgoing = OutgoingWrites::Send;
    assert!(with_step_deps(&mut exec, &mut db, |deps| {
        fallback
            .try_start_lost_own_ops_reconcile(deps, None)
            .unwrap()
    }));
    assert!(matches!(
        fallback.phase,
        DocSyncPhase::DrainPull { ref sub, after: PullFinishAction::ReconcileLostOwnOps }
            if sub.verify.is_none()
                && sub.committed_frontier == crate::sync::steps::doc::step_doc_pull_dek::CommittedFrontierState::Requested
    ));

    // 2) Inline fast path: when `pulled_server_vv` is `Some(...)`, queues the
    //    relay immediately and re-enters `StartPass(Fresh)` with zero extra pulls.
    let mut inline = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    inline.doc_projection = Some(writable_proj);
    inline.outgoing = OutgoingWrites::Send;
    assert!(with_step_deps(&mut exec, &mut db, |deps| {
        inline
            .try_start_lost_own_ops_reconcile(deps, Some(encode_version_vector(&server)))
            .unwrap()
    }));
    assert!(matches!(
        inline.phase,
        DocSyncPhase::StartPass(PassEntry::Fresh)
    ));
    assert_eq!(
        list_queued_history_updates(&mut db, "documents", "loc-1")
            .unwrap()
            .len(),
        1
    );
    assert!(!reconcile_flag(&mut db));
    assert!(decode_server_committed_vv("not-valid-base64!!!").is_err());
}
