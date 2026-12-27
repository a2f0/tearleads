use tearleads_client::repos::incidents::list_security_incidents;

use crate::sync::SyncError;
use crate::sync::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry};
use crate::sync::step_doc_push::RewindAuditState;
use crate::sync::step_projection_checkpoints::record_keying_security_incident;
use crate::test_support::{TempTestDir, open_chacha_db};

use super::tests::{
    bundle_json, doc_projection_with_bundle, make_test_exec, queue_one_edit, seed_doc_row,
    with_step_deps,
};
use super::*;

#[test]
fn pending_marker_survives_more_than_four_transport_failures_and_cached_lag_refetches_live() {
    let dir = TempTestDir::new("key-pin-many-retries");
    let mut db = open_chacha_db(&dir, "pin.db", 0x41);
    let old_pin = bundle_json(2, "a");
    seed_doc_row(&mut db, "loc-1", Some(&old_pin));

    // First post commits `2'` on the server, then its 200 response is lost.
    let committed_heal = bundle_json(2, "b");
    record_pending_self_authored_bundle(&mut db, "documents", "loc-1", &committed_heal).unwrap();

    // Follow with 6 failed retries that each record another pending marker;
    // the earliest committed marker MUST NOT be silently evicted.
    for fill in ["1", "2", "3", "4", "5", "6"] {
        let retry_bundle = bundle_json(2, fill);
        record_pending_self_authored_bundle(&mut db, "documents", "loc-1", &retry_bundle).unwrap();
    }

    // A cached epoch-1 projection must be dropped in favor of a live fetch so
    // retries never spin against stale cached state.
    let mut exec = make_test_exec();
    let stale_proj = doc_projection_with_bundle(&bundle_json(1, "0"));
    exec.insert_verified_doc_projection("doc-1".to_owned(), stale_proj.clone());
    let machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    let dropped = with_step_deps(&mut exec, &mut db, |deps| {
        machine
            .should_drop_held_projection(deps, true, false, &stale_proj)
            .unwrap()
    });
    assert!(dropped);
    assert!(exec.verified_doc_projections.get("doc-1").is_none());

    // When the live fetch observes our committed `2'`, reconciliation succeeds
    // with zero false `key_epoch_reuse` incidents and wipes all pending markers.
    let live_proj = doc_projection_with_bundle(&committed_heal);
    assert_push_bundle_matches_pin(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &live_proj,
        "2026-04-01T00:10:00.000Z",
    )
    .unwrap();
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(committed_heal)
    );
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);
}

#[test]
fn conflicting_projection_is_evicted_and_emits_only_one_incident_without_duplicate_generic_row() {
    let dir = TempTestDir::new("key-pin-evict-repair");
    let mut db = open_chacha_db(&dir, "pin.db", 0x42);
    let pinned = bundle_json(2, "a");
    let conflicting = bundle_json(2, "b");
    seed_doc_row(&mut db, "loc-1", Some(&pinned));
    queue_one_edit(&mut db, "loc-1");

    let conflict_proj = doc_projection_with_bundle(&conflicting);
    let mut exec = make_test_exec();
    exec.insert_verified_doc_projection("doc-1".to_owned(), conflict_proj.clone());

    // 1) Cached conflicting projection is dropped & evicted before push.
    let mut probe = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    let dropped = with_step_deps(&mut exec, &mut db, |deps| {
        probe
            .should_drop_held_projection(deps, true, false, &conflict_proj)
            .unwrap()
    });
    assert!(dropped);
    assert!(exec.verified_doc_projections.get("doc-1").is_none());

    // 2) Live push refusal evicts cached entry and avoids duplicate generic row.
    exec.insert_verified_doc_projection("doc-1".to_owned(), conflict_proj.clone());
    probe.doc_projection = Some(conflict_proj);
    probe.budget.write_access_checked = true;
    let err = with_step_deps(&mut exec, &mut db, |deps| {
        probe
            .enter_push_or_pull_pass(deps, PassEntry::AfterRepair)
            .unwrap_err()
    });
    assert!(
        matches!(err, SyncError::ContentKeyEpochPinConflict(ref c) if c.incident_recorded),
        "expected ContentKeyEpochPinConflict with incident_recorded=true, got {err:?}"
    );
    assert!(exec.verified_doc_projections.get("doc-1").is_none());

    record_keying_security_incident(
        &mut db,
        Some("https://api.tearleads.test"),
        "document.sync",
        "document",
        Some("doc-1"),
        None,
        &err,
        "2026-04-01T00:10:00.000Z",
    );
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "key_epoch_reuse");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_EPOCH_OP);

    // 3) If initial incident persistence failed (`incident_recorded == false`),
    //    `record_keying_security_incident` writes the rich `document.content_key_epoch` row.
    let SyncError::ContentKeyEpochPinConflict(mut unrecorded) = err else {
        panic!("expected ContentKeyEpochPinConflict");
    };
    unrecorded.incident_recorded = false;
    unrecorded.document_id = "doc-2".to_owned();
    let retry_err = SyncError::ContentKeyEpochPinConflict(unrecorded);
    record_keying_security_incident(
        &mut db,
        Some("https://api.tearleads.test"),
        "document.sync",
        "document",
        Some("doc-2"),
        None,
        &retry_err,
        "2026-04-01T00:10:02.000Z",
    );
    let after_retry = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(after_retry.len(), 2);
    assert!(after_retry.iter().any(|i| {
        i.object_id.as_deref() == Some("doc-2") && i.operation == DOCUMENT_CONTENT_KEY_EPOCH_OP
    }));

    // 4) Once the server is repaired back to the pinned bundle, stale pending
    //    markers are cleared so a later rewind to epoch 1 is still audited.
    let stale_heal = bundle_json(2, "c");
    record_pending_self_authored_bundle(&mut db, "documents", "loc-1", &stale_heal).unwrap();
    let repaired_proj = doc_projection_with_bundle(&pinned);
    assert_push_bundle_matches_pin(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &repaired_proj,
        "2026-04-01T00:10:05.000Z",
    )
    .unwrap();
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(pinned)
    );
    let rewound_proj = doc_projection_with_bundle(&bundle_json(1, "1"));
    audit_pinned_content_key_rewind(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &rewound_proj,
        "2026-04-01T00:10:06.000Z",
    )
    .unwrap();
    let after_rewind = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(after_rewind.len(), 3);
    assert!(
        after_rewind
            .iter()
            .any(|i| i.operation == DOCUMENT_CONTENT_KEY_REWIND_OP)
    );
}

#[test]
fn after_409_repair_entry_still_audits_pending_live_rewind_once() {
    let dir = TempTestDir::new("key-pin-409-audit");
    let mut db = open_chacha_db(&dir, "pin.db", 0x43);
    seed_doc_row(&mut db, "loc-1", Some(&bundle_json(2, "a")));

    let mut exec = make_test_exec();
    let mut machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    machine.doc_projection = Some(doc_projection_with_bundle(&bundle_json(1, "1")));
    machine.budget.rewind_audit.note_live_projection();
    let _ = with_step_deps(&mut exec, &mut db, |deps| {
        machine
            .enter_push_or_pull_pass(deps, PassEntry::After409Repair)
            .unwrap()
    });
    assert!(matches!(machine.phase, DocSyncPhase::DrainPull { .. }));
    assert_eq!(machine.budget.rewind_audit, RewindAuditState::Audited);
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);

    // Following up the same rewind with a rotating link-set yield matches the
    // exact evidence-hash incident ID and deduplicates to 1 row (`occurrence_count == 2`).
    let rotating_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "d".repeat(64),
        "predecessorBridge": {
            "predecessorEpoch": 1,
            "predecessorCommitment": "1".repeat(64),
        },
        "signedBundle": { "organizationId": "org-1" },
    });
    crate::sync::document_link_set::submit::record_link_set_pending_pin_for_document(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "doc-1",
        &rotating_bundle,
        "2026-04-01T00:10:02.000Z",
    )
    .unwrap();
    let deduped = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(deduped.len(), 1);
    assert_eq!(deduped[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
    assert_eq!(deduped[0].occurrence_count, 2);
    let ev: Value = serde_json::from_str(&deduped[0].evidence_hashes_json).unwrap();
    assert_eq!(ev["serverContentKeyCommitment"], "1".repeat(64));
}
