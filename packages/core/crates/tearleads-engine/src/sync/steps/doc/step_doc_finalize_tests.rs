//! What the end of a document sync does to a recorded failure.

use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentRecord, DocumentSyncFailure, get_document,
    upsert_document,
};
use tearleads_client::repos::history::append_history_updates;

use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::doc::step_doc_fixtures::{
    WRITTEN_AT, adopt_seed, after_reading, empty_db, first_projection, held_document, lane_in,
    queued_change, with_step_deps,
};

fn run_finalize_case(
    failure_code: &str,
    pull_only: bool,
    with_queued_update: bool,
) -> DocumentSyncFailure {
    let mut db = empty_db();
    let initial_failure = DocumentSyncFailure::Failed {
        code: Some(failure_code.to_owned()),
        message: "queued edit refused".to_owned(),
        attempted_at: WRITTEN_AT.to_owned(),
    };
    let row = DocumentRecord {
        sync_failure: initial_failure,
        ..held_document("notes", "loc-1", "doc-1")
    };
    let _ = upsert_document(&mut db, &row).unwrap();
    if with_queued_update {
        let queued = queued_change("local:upd-1", "notes", "loc-1", "AAAA".to_owned());
        append_history_updates(&mut db, &[queued]).unwrap();
    }
    let mut machine =
        DocumentSyncStepMachine::new("notes", "loc-1", "doc-1").with_pull_only(pull_only);
    machine.doc_projection = Some(first_projection("org-1", "doc-1"));
    with_step_deps(&mut lane_in("org-1", "notes"), &mut db, |deps| {
        machine.finalize_sync(deps).unwrap();
    });
    get_document(&mut db, "notes", "loc-1")
        .unwrap()
        .unwrap()
        .sync_failure
}

#[test]
fn finalize_sync_keeps_failure_only_when_pull_only_has_queued_updates() {
    assert!(matches!(
        run_finalize_case("peer_refusal", true, true),
        DocumentSyncFailure::Failed { ref code, .. } if code.as_deref() == Some("peer_refusal")
    ));
    assert_eq!(
        run_finalize_case("peer_refusal", true, false),
        DocumentSyncFailure::None
    );
    assert_eq!(
        run_finalize_case("peer_refusal", false, true),
        DocumentSyncFailure::None
    );
}

#[test]
fn finalize_sync_preserves_blob_bytes_missing() {
    for (pull_only, with_queued_update) in [(true, true), (true, false), (false, true)] {
        assert!(
            run_finalize_case(
                BLOB_BYTES_MISSING_REFUSAL_CODE,
                pull_only,
                with_queued_update
            )
            .is_blob_bytes_missing(),
            "pull_only={pull_only}, with_queued_update={with_queued_update}"
        );
    }
}

#[test]
fn read_only_pull_runs_adopted_seed_check_before_finalizing() {
    use crate::crdt::create_document_with_peer_id;
    use crate::crdt::document_shape::{initialize_document_kind, write_seed_tag};
    use crate::sync::step_doc::{DocSyncPhase, PassEntry, PullFinishAction};

    let mut db = empty_db();
    let doc = create_document_with_peer_id(11).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    write_seed_tag(&doc, "seed-tag-readonly").unwrap();
    adopt_seed(&mut db, "documents", ("loc-seed", "doc-seed"), &doc);

    let mut machine =
        DocumentSyncStepMachine::new("documents", "loc-seed", "doc-seed").with_pull_only(true);
    machine.doc_projection = Some(first_projection("org-1", "doc-seed"));
    let _ = with_step_deps(&mut lane_in("org-1", "documents"), &mut db, |deps| {
        machine.enter_push_or_pull_pass(deps, PassEntry::Fresh)
    })
    .unwrap();
    assert!(
        matches!(
            machine.phase,
            DocSyncPhase::DrainPull {
                after: PullFinishAction::ReconcileAdoptedSeed { ref expected_seed_tag },
                ..
            } if expected_seed_tag == "seed-tag-readonly"
        ),
        "pull_only sync on adopted never-synced seed must run adopted-seed check before finalizing"
    );
}

#[test]
fn adopted_seed_reconcile_aborts_when_verify_cursor_stalled() {
    use crate::sync::SyncError;
    use crate::sync::step_doc_verify::VerifyStopReason;

    let (mut machine, mut sub) = after_reading(
        "documents",
        ("loc-stalled", "doc-stalled"),
        first_projection("org-1", "doc-stalled"),
        |verify| {
            verify.stop_reason = Some(VerifyStopReason::Rejected);
            verify.page_cursor = Some("cur-repeat".to_owned());
        },
    );
    let err = with_step_deps(
        &mut lane_in("org-1", "documents"),
        &mut empty_db(),
        |deps| machine.finish_adopted_seed_reconcile(deps, &mut sub, "seed-tag-stalled"),
    )
    .unwrap_err();
    assert!(
        matches!(err, SyncError::Protocol(ref msg) if msg.contains("stalled before confirming")),
        "expected stalled Protocol error, got {err:?}"
    );
}

#[test]
fn verify_cursor_stops_after_256_empty_pages_and_resets_streak_on_non_empty() {
    use crate::sync::document_sync_wire::{
        DocumentPullFrontier, DocumentSyncPullPageWire, DocumentSyncResponseWire,
    };
    use crate::sync::step_doc_verify::{
        MAX_CONSECUTIVE_EMPTY_VERIFY_PAGES, VerifyScratchState, VerifyStopReason,
        advance_verify_cursor_after_page,
    };
    use crate::sync::steps::doc::step_doc_pull_dek::PullPageContext;
    use crate::sync::trust::held_people::HeldPeople;

    let make_page = |cursor: &str, page_count: u32| PullPageContext {
        base_frontier: DocumentPullFrontier {
            document_id: "doc-empty".to_owned(),
            content_key_epoch: 1,
            expected_link_set_manifest_hash: "m".to_owned(),
            expected_target_hash: "t".to_owned(),
            local_version_vector: None,
            max_page_updates: None,
            min_lsn: None,
            processed_through_update_id: None,
            pull_cursor: None,
        },
        response: DocumentSyncResponseWire {
            document_id: "doc-empty".to_owned(),
            commit_lsn: None,
            commit_lsn_tracked: false,
            accepted_outgoing_update_ids: Vec::new(),
            accepted_outgoing_update_created_at: None,
            content_key_bundles: Vec::new(),
            updates: Vec::new(),
            pull_page: DocumentSyncPullPageWire {
                has_more: true,
                next_cursor: Some(cursor.to_owned()),
                through_update_count: 1,
                through_update_id: None,
                committed_version_vector: None,
                processed_cursor_missing: false,
            },
        },
        is_first_page: page_count == 0,
        sent_cursor: None,
        page_count,
        held: HeldPeople::default(),
        warmed_claim_authors: false,
    };

    let mut state = VerifyScratchState::default();
    let mut page_count = 0_u32;
    let limit = MAX_CONSECUTIVE_EMPTY_VERIFY_PAGES;
    for i in 0..(limit - 1) {
        let next = advance_verify_cursor_after_page(
            &mut state,
            make_page(&format!("a-{i}"), page_count),
            &[],
            0,
        );
        assert!(next.is_some(), "should advance on empty page {i}");
        page_count = next.unwrap().2;
    }
    // One non-empty page resets the empty-page streak back to 0.
    let reset =
        advance_verify_cursor_after_page(&mut state, make_page("non-empty", page_count), &[], 1);
    assert!(reset.is_some());
    page_count = reset.unwrap().2;

    for i in 0..(limit - 1) {
        let next = advance_verify_cursor_after_page(
            &mut state,
            make_page(&format!("b-{i}"), page_count),
            &[],
            0,
        );
        assert!(
            next.is_some(),
            "should advance after reset on empty page {i}"
        );
        page_count = next.unwrap().2;
    }
    assert_eq!(state.stop_reason, None);
    let stopped =
        advance_verify_cursor_after_page(&mut state, make_page("b-limit", page_count), &[], 0);
    assert!(stopped.is_none());
    assert_eq!(state.stop_reason, Some(VerifyStopReason::Unsettled));
}
