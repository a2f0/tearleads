#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::verdicts::{
    DocumentPeerPreemption, DocumentSyncVerdictInput, DocumentSyncVerdictOutcome,
    DocumentVoidStage, DocumentVoidVerdict, MAX_LORO_RUNTIME_ATTEMPTS, PullPageKind,
    PullPagePosition, get_document_sync_progress, list_final_void_update_ids,
    list_recorded_import_voids, record_committed_seed_progress, record_document_sync_verdicts,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

fn open_migrated_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn seed_doc(db: &mut NativeSqliteConnection, app_kind: &str, local_id: &str, doc_id: &str) {
    let _ = upsert_document(
        db,
        &DocumentRecord {
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(doc_id.to_owned()),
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
            snapshot_end_version: "vv-frontier".to_owned(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
}

fn record_single_void(
    db: &mut NativeSqliteConnection,
    local_id: &str,
    document_id: &str,
    judge: &str,
    void: Option<DocumentVoidVerdict>,
    accepted: &[String],
    pos: &PullPagePosition,
) -> DocumentSyncVerdictOutcome {
    let voids = void.into_iter().collect::<Vec<_>>();
    record_document_sync_verdicts(
        db,
        &DocumentSyncVerdictInput {
            app_kind: "notes",
            local_id,
            document_id,
            judge,
            now_iso: "2026-04-01T00:00:02Z",
            accepted_update_ids: accepted,
            voids: &voids,
            preemptions: &[],
            pull_page: Some(pos),
        },
    )
    .unwrap()
}

#[test]
fn verdicts_advance_cursor_on_last_page_and_enforce_runtime_attempt_cap() {
    let mut db = open_migrated_db();
    seed_doc(&mut db, "notes", "loc-1", "doc-1");
    let judge = "void-rules-8:loro-rs-1.20.0";

    // Page 1 (not last): records decrypt void + 1st loro_runtime attempt, does NOT advance cursor.
    let page1_pos = PullPagePosition {
        kind: PullPageKind::First,
        sent_cursor: None,
        through_update_count: 2,
        through_update_id: Some("upd-2".to_owned()),
    };
    let out1 = record_document_sync_verdicts(
        &mut db,
        &DocumentSyncVerdictInput {
            app_kind: "notes",
            local_id: "loc-1",
            document_id: "doc-1",
            judge,
            now_iso: "2026-04-01T00:00:01Z",
            accepted_update_ids: &["upd-0".to_owned()],
            voids: &[
                DocumentVoidVerdict {
                    update_id: "upd-1".to_owned(),
                    stage: DocumentVoidStage::Decrypt,
                    message: "bad tag".to_owned(),
                    attempts: None,
                },
                DocumentVoidVerdict {
                    update_id: "upd-2".to_owned(),
                    stage: DocumentVoidStage::LoroRuntime,
                    message: "transient panic".to_owned(),
                    attempts: Some(1),
                },
            ],
            preemptions: &[DocumentPeerPreemption {
                update_id: "upd-1".to_owned(),
                peer_id: "42".to_owned(),
                writer_user_id: Some("mallory".to_owned()),
                author_fingerprint: Some("a".repeat(64)),
            }],
            pull_page: Some(&page1_pos),
        },
    )
    .unwrap();
    assert_eq!(
        out1.newly_voided_update_ids,
        vec!["upd-1".to_owned(), "upd-2".to_owned()]
    );
    assert_eq!(out1.newly_preempted_update_ids, vec!["upd-1".to_owned()]);
    let prog1 = get_document_sync_progress(&mut db, "notes", "loc-1")
        .unwrap()
        .unwrap();
    assert!(prog1.through_update_id.is_none());
    assert_eq!(prog1.pull_judge.as_deref(), Some(judge));

    // Decrypt void is immediately final; LoroRuntime attempt 1/3 is NOT final.
    let finals1 = list_final_void_update_ids(&mut db, "doc-1", judge).unwrap();
    assert_eq!(finals1, vec!["upd-1".to_owned()]);
    let import_voids = list_recorded_import_voids(&mut db, "notes", "loc-1", judge).unwrap();
    assert_eq!(import_voids.len(), 1);
    assert_eq!(import_voids[0].update_id, "upd-2");
    assert_eq!(import_voids[0].attempts, Some(1));
    assert!(!import_voids[0].is_final());

    // Attempts 2 and 3 reach MAX_LORO_RUNTIME_ATTEMPTS -> final!
    for expected_attempt in 2..=MAX_LORO_RUNTIME_ATTEMPTS {
        let is_last = expected_attempt == MAX_LORO_RUNTIME_ATTEMPTS;
        let _ = record_single_void(
            &mut db,
            "loc-1",
            "doc-1",
            judge,
            Some(DocumentVoidVerdict {
                update_id: "upd-2".to_owned(),
                stage: DocumentVoidStage::LoroRuntime,
                message: "still panicking".to_owned(),
                attempts: Some(expected_attempt),
            }),
            &[],
            &PullPagePosition {
                kind: if is_last {
                    PullPageKind::Single
                } else {
                    PullPageKind::First
                },
                sent_cursor: None,
                through_update_count: 3,
                through_update_id: Some("upd-3".to_owned()),
            },
        );
        let finals = list_final_void_update_ids(&mut db, "doc-1", judge).unwrap();
        if is_last {
            assert_eq!(finals, vec!["upd-1".to_owned(), "upd-2".to_owned()]);
        } else {
            assert_eq!(finals, vec!["upd-1".to_owned()]);
        }
    }

    // Last page advanced cursor to "upd-3".
    let prog = get_document_sync_progress(&mut db, "notes", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(prog.through_update_id.as_deref(), Some("upd-3"));
    assert_eq!(prog.judge.as_deref(), Some(judge));
    assert_eq!(prog.through_version.as_deref(), Some("vv-frontier"));
}

#[test]
fn judge_upgrade_clears_old_voids_and_held_page_abandons_in_progress_pull() {
    let mut db = open_migrated_db();
    seed_doc(&mut db, "notes", "loc-2", "doc-2");
    let judge_v1 = "void-rules-8:loro-rs-1.20.0";
    let judge_v2 = "void-rules-9:loro-rs-2.0.0";

    // Seed initial committed progress.
    record_committed_seed_progress(
        &mut db,
        "notes",
        "loc-2",
        "doc-2",
        "seed-upd-1",
        "vv-seed-1",
        judge_v1,
    )
    .unwrap();
    let seeded = get_document_sync_progress(&mut db, "notes", "loc-2")
        .unwrap()
        .unwrap();
    assert_eq!(seeded.through_update_id.as_deref(), Some("seed-upd-1"));
    assert_eq!(seeded.through_version.as_deref(), Some("vv-seed-1"));

    // Record a final LoroImport void under judge_v1 and advance cursor.
    let _ = record_single_void(
        &mut db,
        "loc-2",
        "doc-2",
        judge_v1,
        Some(DocumentVoidVerdict {
            update_id: "upd-bad".to_owned(),
            stage: DocumentVoidStage::LoroImport,
            message: "corrupt loro frame".to_owned(),
            attempts: None,
        }),
        &[],
        &PullPagePosition {
            kind: PullPageKind::Single,
            sent_cursor: Some("seed-upd-1".to_owned()),
            through_update_count: 2,
            through_update_id: Some("upd-bad".to_owned()),
        },
    );
    assert_eq!(
        list_final_void_update_ids(&mut db, "doc-2", judge_v1).unwrap(),
        vec!["upd-bad".to_owned()]
    );

    // Held page does NOT advance through_update_id and clears pull premise.
    let _ = record_single_void(
        &mut db,
        "loc-2",
        "doc-2",
        judge_v1,
        None,
        &[],
        &PullPagePosition {
            kind: PullPageKind::Held,
            sent_cursor: Some("upd-bad".to_owned()),
            through_update_count: 3,
            through_update_id: Some("upd-held".to_owned()),
        },
    );
    let after_held = get_document_sync_progress(&mut db, "notes", "loc-2")
        .unwrap()
        .unwrap();
    assert_eq!(after_held.through_update_id.as_deref(), Some("upd-bad"));
    assert!(after_held.pull_judge.is_none());

    // Judge upgrade to judge_v2 (full un-cursored pass) deletes old-judge void rows!
    let _ = record_single_void(
        &mut db,
        "loc-2",
        "doc-2",
        judge_v2,
        None,
        &["upd-v2-clean".to_owned()],
        &PullPagePosition {
            kind: PullPageKind::Single,
            sent_cursor: None,
            through_update_count: 1,
            through_update_id: Some("upd-v2-clean".to_owned()),
        },
    );
    assert_eq!(
        list_recorded_import_voids(&mut db, "notes", "loc-2", judge_v1)
            .unwrap()
            .len(),
        0
    );
    let prog = get_document_sync_progress(&mut db, "notes", "loc-2")
        .unwrap()
        .unwrap();
    assert_eq!(prog.judge.as_deref(), Some(judge_v2));
    assert_eq!(prog.through_update_id.as_deref(), Some("upd-v2-clean"));
}

fn page_pos(
    kind: PullPageKind,
    sent_cursor: Option<&str>,
    count: i64,
    through: &str,
) -> PullPagePosition {
    PullPagePosition {
        kind,
        sent_cursor: sent_cursor.map(str::to_owned),
        through_update_count: count,
        through_update_id: Some(through.to_owned()),
    }
}

#[test]
fn multi_page_cursor_premise_advances_and_abandons_on_mismatch() {
    let mut db = open_migrated_db();
    seed_doc(&mut db, "notes", "loc-mp", "doc-mp");
    let judge_a = "void-rules-8:a";

    // Page 1 (First) -> Pulling premise recorded.
    let _ = record_single_void(
        &mut db,
        "loc-mp",
        "doc-mp",
        judge_a,
        None,
        &[],
        &page_pos(PullPageKind::First, Some("cur-0"), 1, "upd-1"),
    );
    let p1 = get_document_sync_progress(&mut db, "notes", "loc-mp")
        .unwrap()
        .unwrap();
    assert_eq!(p1.pull_judge.as_deref(), Some(judge_a));
    assert_eq!(p1.pull_sent_cursor.as_deref(), Some("cur-0"));
    assert!(p1.through_update_id.is_none());

    // Page 2 (Middle, matching sent_cursor) -> Unchanged (premise preserved).
    let _ = record_single_void(
        &mut db,
        "loc-mp",
        "doc-mp",
        judge_a,
        None,
        &[],
        &page_pos(PullPageKind::Middle, Some("cur-0"), 2, "upd-2"),
    );
    let p2 = get_document_sync_progress(&mut db, "notes", "loc-mp")
        .unwrap()
        .unwrap();
    assert_eq!(p2.pull_judge.as_deref(), Some(judge_a));
    assert!(p2.through_update_id.is_none());

    // Page 3 (Last, matching sent_cursor) -> Advanced to upd-3!
    let _ = record_single_void(
        &mut db,
        "loc-mp",
        "doc-mp",
        judge_a,
        None,
        &[],
        &page_pos(PullPageKind::Last, Some("cur-0"), 3, "upd-3"),
    );
    let p3 = get_document_sync_progress(&mut db, "notes", "loc-mp")
        .unwrap()
        .unwrap();
    assert_eq!(p3.through_update_id.as_deref(), Some("upd-3"));
    assert!(p3.pull_judge.is_none());

    // Mismatched sent_cursor on page 2 -> Abandoned (cursor does not advance).
    let _ = record_single_void(
        &mut db,
        "loc-mp",
        "doc-mp",
        judge_a,
        None,
        &[],
        &page_pos(PullPageKind::First, Some("upd-3"), 4, "upd-4"),
    );
    let _ = record_single_void(
        &mut db,
        "loc-mp",
        "doc-mp",
        judge_a,
        None,
        &[],
        &page_pos(PullPageKind::Last, Some("stale-other"), 5, "upd-5"),
    );
    let p_abandoned = get_document_sync_progress(&mut db, "notes", "loc-mp")
        .unwrap()
        .unwrap();
    assert_eq!(p_abandoned.through_update_id.as_deref(), Some("upd-3"));
    assert!(p_abandoned.pull_judge.is_none());
}

#[test]
fn judge_upgrade_resets_attempts_reports_newly_voided_and_rebind_clears_pulling_and_advanced() {
    let mut db = open_migrated_db();
    seed_doc(&mut db, "notes", "loc-jr", "doc-jr");
    let judge_a = "void-rules-8:a";
    let judge_b = "void-rules-9:b";

    let out_a = record_single_void(
        &mut db,
        "loc-jr",
        "doc-jr",
        judge_a,
        Some(DocumentVoidVerdict {
            update_id: "upd-rt".to_owned(),
            stage: DocumentVoidStage::LoroRuntime,
            message: "oom 1".to_owned(),
            attempts: Some(2),
        }),
        &[],
        &page_pos(PullPageKind::First, None, 1, "upd-rt"),
    );
    assert_eq!(out_a.newly_voided_update_ids, vec!["upd-rt".to_owned()]);
    let out_b = record_single_void(
        &mut db,
        "loc-jr",
        "doc-jr",
        judge_b,
        Some(DocumentVoidVerdict {
            update_id: "upd-rt".to_owned(),
            stage: DocumentVoidStage::LoroRuntime,
            message: "fresh attempt".to_owned(),
            attempts: Some(1),
        }),
        &[],
        &page_pos(PullPageKind::First, None, 1, "upd-rt"),
    );
    assert_eq!(out_b.newly_voided_update_ids, vec!["upd-rt".to_owned()]);
    let voids_b = list_recorded_import_voids(&mut db, "notes", "loc-jr", judge_b).unwrap();
    assert_eq!(voids_b.len(), 1);
    assert_eq!(voids_b[0].attempts, Some(1));
    assert!(!voids_b[0].is_final());

    // Rebinding document_sync_progress to a new server document_id must clear
    // old through_* on BOTH Pulling (First) and Advanced (Single empty) transitions!
    seed_doc(&mut db, "notes", "loc-rb", "doc-old");
    let _ = record_single_void(
        &mut db,
        "loc-rb",
        "doc-old",
        judge_a,
        None,
        &[],
        &page_pos(PullPageKind::Single, None, 4, "upd-old-4"),
    );
    seed_doc(&mut db, "notes", "loc-rb", "doc-rebound");
    let _ = record_single_void(
        &mut db,
        "loc-rb",
        "doc-rebound",
        judge_a,
        None,
        &[],
        &page_pos(PullPageKind::First, None, 1, "upd-new-1"),
    );
    let p_pulling = get_document_sync_progress(&mut db, "notes", "loc-rb")
        .unwrap()
        .unwrap();
    assert_eq!(p_pulling.document_id, "doc-rebound");
    assert_eq!(p_pulling.through_update_id, None);
    assert_eq!(p_pulling.through_update_count, None);
    assert_eq!(p_pulling.through_version, None);
    assert_eq!(p_pulling.judge, None);
    assert_eq!(p_pulling.pull_judge.as_deref(), Some(judge_a));

    // Also verify Advanced empty page after rebind clears prior cursor.
    seed_doc(&mut db, "notes", "loc-rb2", "doc-old-2");
    let _ = record_single_void(
        &mut db,
        "loc-rb2",
        "doc-old-2",
        judge_a,
        None,
        &[],
        &page_pos(PullPageKind::Single, None, 4, "upd-old-4"),
    );
    seed_doc(&mut db, "notes", "loc-rb2", "doc-rebound-2");
    let _ = record_single_void(
        &mut db,
        "loc-rb2",
        "doc-rebound-2",
        judge_a,
        None,
        &[],
        &PullPagePosition {
            kind: PullPageKind::Single,
            sent_cursor: None,
            through_update_count: 0,
            through_update_id: None,
        },
    );
    let p_new = get_document_sync_progress(&mut db, "notes", "loc-rb2")
        .unwrap()
        .unwrap();
    assert_eq!(p_new.document_id, "doc-rebound-2");
    assert_eq!(p_new.through_update_id, None);
    assert_eq!(p_new.through_update_count, None);
}
