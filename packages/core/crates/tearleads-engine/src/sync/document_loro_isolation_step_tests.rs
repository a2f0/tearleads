//! Step-machine, concurrency, history-window, lifetime carry-over, judge-upgrade,
//! and remote-reset tests for [`super::document_loro_isolation`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::document_runtime::{
    LoroRuntimeAttemptInput, LoroWindowKind, get_loro_isolation, record_loro_runtime_attempt,
    set_loro_isolation,
};
use tearleads_client::repos::verdicts::{
    DocumentSyncVerdictInput, DocumentVoidStage, DocumentVoidVerdict, list_final_void_update_ids,
    list_recorded_import_voids, record_document_sync_verdicts,
};

use super::document_loro_isolation::{LoroReadWindowScope, scope_needs_isolated_pull};
use super::document_loro_isolation_tests::{
    APP, DOC_ID, LOCAL_ID, NOW, ORG_ID, claim_for, iso_limit, open_win, record_attempt, scope,
    seed_window,
};
use super::document_pull::DOCUMENT_VERDICT_JUDGE;
use super::remote_reset_clear::queue_whole_document;
use super::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry};
use super::step_doc_pull_dek::key_pin::tests::{make_test_exec, with_step_deps};
use super::step_doc_verify::VerifyDocumentHistoryStepMachine;
use super::step_http::SyncStepProgress;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db, seed_document_stub};

#[test]
fn first_pull_crashes_concurrent_and_history_windows_follow_isolation_rules() {
    let dir = TempTestDir::new("loro-iso-first");
    let mut db = open_chacha_db(&dir, "loro.db", 0x63);
    for life in ["life-a", "life-b", "life-c"] {
        seed_window(&mut db, APP, LOCAL_ID, life, r#"["u-first-killer"]"#, true);
        let _ = claim_for(&mut db, LOCAL_ID, "life-next");
    }
    assert_eq!(
        list_final_void_update_ids(&mut db, DOC_ID, DOCUMENT_VERDICT_JUDGE).unwrap(),
        vec!["u-first-killer"]
    );

    // Rebound local row must refuse recording attempts for another document_id.
    seed_document_stub(&mut db, APP, "loc-rebound", "doc-other");
    assert_eq!(record_attempt(&mut db, "loc-rebound", "u-x"), None);

    // Existing deterministic LoroImport void under the same judge is never downgraded;
    // a newer judge starts fresh at attempt 1.
    seed_document_stub(&mut db, APP, "loc-det", DOC_ID);
    let _ = record_document_sync_verdicts(
        &mut db,
        &DocumentSyncVerdictInput {
            app_kind: APP,
            local_id: "loc-det",
            document_id: DOC_ID,
            judge: DOCUMENT_VERDICT_JUDGE,
            now_iso: NOW,
            accepted_update_ids: &[],
            voids: &[DocumentVoidVerdict {
                update_id: "u-det".to_owned(),
                stage: DocumentVoidStage::LoroImport,
                message: "reused op".to_owned(),
                attempts: None,
            }],
            preemptions: &[],
            pull_page: None,
        },
    )
    .unwrap();
    assert_eq!(record_attempt(&mut db, "loc-det", "u-det"), None);
    let voids =
        list_recorded_import_voids(&mut db, APP, "loc-det", DOCUMENT_VERDICT_JUDGE).unwrap();
    assert_eq!(voids.len(), 1);
    assert_eq!(voids[0].stage, DocumentVoidStage::LoroImport);
    let upgraded = record_loro_runtime_attempt(
        &mut db,
        &LoroRuntimeAttemptInput {
            app_kind: APP,
            local_id: "loc-det",
            document_id: DOC_ID,
            update_id: "u-det",
            judge: "void-rules-99:next",
            message: "crash",
            now_iso: NOW,
        },
    )
    .unwrap();
    assert_eq!(upgraded, Some(1));

    // Concurrent History window marks lifetime's Read window non-counting without clobbering it.
    let uids = vec!["u-solo".to_owned()];
    assert!(open_win(
        &mut db,
        "loc-a",
        scope("life-conc", "w-1"),
        LoroWindowKind::Read,
        &uids,
    ));
    let hist = LoroReadWindowScope {
        lifetime_id: "life-conc",
        window_id: "w-hist",
        counts: false,
    };
    let _ = open_win(&mut db, "loc-a", hist, LoroWindowKind::History, &uids);
    assert!(
        scope_needs_isolated_pull(&mut db, APP, "loc-a", DOC_ID, "life-after").unwrap(),
        "foreign window must exclude scope from batch prefetch"
    );
    let claim = claim_for(&mut db, "loc-a", "life-after");
    assert_eq!(claim.counted_attempts, Vec::new());
    assert_eq!(claim.isolated_windows, 1);
    assert!(
        scope_needs_isolated_pull(&mut db, APP, "loc-a", DOC_ID, "life-after").unwrap(),
        "active isolation must exclude scope from batch prefetch"
    );

    // Standalone History orphan is discarded (0 attempts, 0 isolation).
    let solo_h = LoroReadWindowScope {
        lifetime_id: "life-h",
        window_id: "w-h",
        counts: false,
    };
    let _ = open_win(&mut db, "loc-h", solo_h, LoroWindowKind::History, &uids);
    let h_claim = claim_for(&mut db, "loc-h", "life-after");
    assert_eq!(h_claim.discarded_windows, 1);
    assert_eq!(h_claim.counted_attempts, Vec::new());
    assert_eq!(iso_limit(&mut db, "loc-h"), None);
    assert!(!scope_needs_isolated_pull(&mut db, APP, "loc-h", DOC_ID, "life-after").unwrap());
}

#[test]
fn step_machine_claims_orphan_sends_max_page_updates_1_and_verify_skips_isolating() {
    let dir = TempTestDir::new("loro-iso-step");
    let mut db = open_chacha_db(&dir, "loro.db", 0x64);
    seed_document_stub(&mut db, "documents", LOCAL_ID, DOC_ID);
    seed_window(
        &mut db,
        "documents",
        LOCAL_ID,
        "crashed-life",
        r#"["u-1","u-2"]"#,
        false,
    );

    let proj = json!({
        "documentId": DOC_ID,
        "documentManifest": {
            "manifestHash": "a".repeat(64),
            "state": { "organizationId": ORG_ID, "linkedContainerIds": ["c-1"] }
        },
        "contentKeyBundle": {
            "contentKeyEpoch": 1,
            "contentKeyCommitment": "b".repeat(64),
            "linkSetManifestHash": "a".repeat(64),
            "targetHash": "c".repeat(64),
        },
    });
    let mut exec = make_test_exec().with_loro_lifetime_id("fresh-life");
    let mut carried = make_test_exec();
    carried.carry_over_caches_from(&exec);
    assert_eq!(carried.loro_lifetime_id(), Some("fresh-life"));

    let mut sync_machine = DocumentSyncStepMachine::new("documents", LOCAL_ID, DOC_ID);
    sync_machine.doc_projection = Some(proj);
    sync_machine.phase = DocSyncPhase::StartPass(PassEntry::Fresh);

    let progress =
        with_step_deps(&mut exec, &mut db, |deps| sync_machine.step(deps, None)).unwrap();
    let SyncStepProgress::NeedHttp(req) = progress else {
        panic!("expected isolated pull HTTP request");
    };
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    assert_eq!(body.get("maxPageUpdates").and_then(Value::as_u64), Some(1));
    assert!(
        get_loro_isolation(&mut db, "documents", LOCAL_ID)
            .unwrap()
            .is_some()
    );

    // VerifyDocumentHistoryStepMachine on an isolating scope reads nothing and returns unavailable.
    let mut verify = VerifyDocumentHistoryStepMachine::new("documents", LOCAL_ID, DOC_ID);
    let verify_out = with_step_deps(&mut exec, &mut db, |deps| verify.step(deps, None)).unwrap();
    let SyncStepProgress::Done(report) = verify_out else {
        panic!("verify on isolating scope must not send HTTP requests");
    };
    assert_eq!(report["status"], "unavailable");
    assert_eq!(report["reason"], "unsettled");

    // Remote reset clears both document_loro_windows and document_loro_isolation.
    set_loro_isolation(&mut db, "documents", LOCAL_ID, Some((DOC_ID, r#"["u-2"]"#))).unwrap();
    let mut rng = TestRng(77);
    queue_whole_document(&mut db, &mut rng, "documents", LOCAL_ID, NOW).unwrap();
    assert_eq!(
        get_loro_isolation(&mut db, "documents", LOCAL_ID).unwrap(),
        None
    );
}
