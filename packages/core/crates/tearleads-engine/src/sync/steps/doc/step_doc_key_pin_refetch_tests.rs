use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpResponse, PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort,
};
use tearleads_client::repos::incidents::list_security_incidents;

use crate::sync::SyncError;
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, PassEntry, ProjectionRefreshKind, PullFinishAction,
};
use crate::sync::step_http::{ConcreteStepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::steps::doc::step_doc_pull::{DrainPullPagesStep, PullPhase};
use crate::sync::steps::doc::step_doc_push::RewindAuditState;
use crate::sync::steps::doc::step_doc_refused::WriteAccessCheck;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::repair::step_repair::{RepairDocumentAncestorsStep, RepairPhase};
use crate::sync::steps::step_machine_repair_fixture::{
    TestActor, build_stale_ancestor_repair_sequence,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

use super::tests::{
    bundle_json, doc_projection_with_bundle, make_test_exec, seed_doc_row, with_step_deps,
};
use super::*;

const REF_ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const REF_USER_ID: &str = "44444444-5555-4666-8777-888888888888";
const REF_DEV_ID: &str = "55555555-6666-4777-8888-999999999999";
const REF_DOC_ID: &str = "33333333-4444-4555-8666-777777777777";

struct FailIncidentInsert<S>(S);

impl<S: StoragePort> StoragePort for FailIncidentInsert<S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains("INSERT INTO \"security_incidents\"") {
            return Err(PortError::Io("simulated incident write failure".to_owned()));
        }
        self.0.exec(query)
    }
}

fn json_ok_http(body: &Value) -> HttpResponse {
    HttpResponse {
        status: 200,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

fn seed_ref_doc(db: &mut impl StoragePort, pin: &Value) {
    seed_doc_row(db, "loc-1", Some(pin));
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET document_id = ?1 WHERE app_kind = 'documents' AND local_id = 'loc-1'"#
                .to_owned(),
            bindings: vec![SqlValue::Text(REF_DOC_ID.to_owned())],
        })
        .unwrap();
}

fn assert_single_rewind_incident(db: &mut impl StoragePort) {
    let incidents = list_security_incidents(db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
}

fn signed_epoch1_doc_fixture() -> (crate::sync::executor::DefaultSyncLaneExecutor, Value, Value) {
    let mut rng = TestRng(77);
    let actor = TestActor::new(9, REF_ORG_ID, REF_USER_ID, REF_DEV_ID);
    let seq = build_stale_ancestor_repair_sequence(&mut rng, &actor, REF_ORG_ID, REF_DOC_ID, false);
    let mut exec = crate::sync::executor::DefaultSyncLaneExecutor::new(
        actor.author.clone(),
        actor.caller_keys.clone(),
        "documents",
        77,
    );
    exec.register_trusted_signer_key(
        WriterKeyIdentity::new(REF_USER_ID, REF_DEV_ID, &actor.signer_fp),
        actor.author.signer_public_key.clone(),
    )
    .unwrap();
    let cached_epoch2 = doc_projection_with_bundle(&bundle_json(2, "a"));
    (exec, cached_epoch2, seq.current_doc_batch)
}

#[test]
fn cached_pass_audits_live_epoch1_refetch_in_repair_and_write_access() {
    let (base_exec, cached_epoch2, epoch1_batch) = signed_epoch1_doc_fixture();
    let ep2_pin = bundle_json(2, "a");

    // 1) Ancestor repair refetches a rewound live epoch-1 projection from a cached pass.
    let dir1 = TempTestDir::new("key-pin-repair-refetch");
    let mut db1 = open_chacha_db(&dir1, "pin.db", 0x51);
    seed_ref_doc(&mut db1, &ep2_pin);
    let mut exec1 = base_exec.clone();
    let mut m1 = DocumentSyncStepMachine::new("documents", "loc-1", REF_DOC_ID);
    m1.doc_projection = Some(cached_epoch2.clone());
    let mut repair = RepairDocumentAncestorsStep::new(REF_DOC_ID.to_owned(), cached_epoch2.clone());
    repair.phase = RepairPhase::RefreshDocumentProjection(Box::new(
        FetchVerifiedProjectionStep::document(REF_DOC_ID),
    ));
    with_step_deps(&mut exec1, &mut db1, |deps| {
        assert!(
            m1.step_repair_ancestors(deps, false, Box::new(repair), None)
                .unwrap()
                .is_some()
        );
        let DocSyncPhase::RepairAncestors {
            after_409_repair,
            sub,
        } = std::mem::replace(&mut m1.phase, DocSyncPhase::Done)
        else {
            panic!("expected RepairAncestors phase");
        };
        assert!(
            m1.step_repair_ancestors(
                deps,
                after_409_repair,
                sub,
                Some(Ok(json_ok_http(&epoch1_batch))),
            )
            .unwrap()
            .is_none()
        );
        let _ = m1
            .enter_push_or_pull_pass(deps, PassEntry::AfterRepair)
            .unwrap();
    });
    assert_single_rewind_incident(&mut db1);

    // 2) Write-access check refetches a rewound live epoch-1 projection from a cached pass.
    let dir2 = TempTestDir::new("key-pin-write-access-refetch");
    let mut db2 = open_chacha_db(&dir2, "pin.db", 0x52);
    seed_ref_doc(&mut db2, &ep2_pin);
    let mut exec2 = base_exec;
    let mut m2 = DocumentSyncStepMachine::new("documents", "loc-1", REF_DOC_ID);
    m2.doc_projection = Some(cached_epoch2);
    with_step_deps(&mut exec2, &mut db2, |deps| {
        assert!(
            m2.step_check_write_access(
                deps,
                Box::new(WriteAccessCheck::document_for_test(REF_DOC_ID)),
                None,
            )
            .unwrap()
            .is_some()
        );
        let DocSyncPhase::CheckWriteAccess(check) =
            std::mem::replace(&mut m2.phase, DocSyncPhase::Done)
        else {
            panic!("expected CheckWriteAccess phase");
        };
        assert!(
            m2.step_check_write_access(deps, check, Some(Ok(json_ok_http(&epoch1_batch))))
                .unwrap()
                .is_none()
        );
        let _ = m2.enter_push_or_pull_pass(deps, PassEntry::Fresh).unwrap();
    });
    assert_single_rewind_incident(&mut db2);
}

#[test]
fn cached_pass_audits_live_epoch1_refetch_in_stale_pull() {
    let (mut exec3, cached_epoch2, epoch1_batch) = signed_epoch1_doc_fixture();
    let dir3 = TempTestDir::new("key-pin-pull-stale-refetch");
    let mut db3 = open_chacha_db(&dir3, "pin.db", 0x53);
    seed_ref_doc(&mut db3, &bundle_json(2, "a"));
    let mut m3 = DocumentSyncStepMachine::new("documents", "loc-1", REF_DOC_ID);
    m3.doc_projection = Some(cached_epoch2.clone());
    let mut pull = DrainPullPagesStep::pull_all(
        "documents".to_owned(),
        "loc-1".to_owned(),
        REF_DOC_ID.to_owned(),
        cached_epoch2,
    );
    pull.phase = PullPhase::RefreshStaleProjection {
        next_stale_attempt: 1,
        sub: Box::new(FetchVerifiedProjectionStep::document(REF_DOC_ID)),
    };
    let empty_pull_resp = json!({
        "documentId": REF_DOC_ID,
        "acceptedOutgoingUpdateIds": [],
        "commitLsn": "0/0",
        "commitLsnMode": "untracked",
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false,
            "nextCursor": Value::Null,
            "throughUpdateCount": 0,
            "throughUpdateId": Value::Null,
        },
        "updates": [],
    });
    with_step_deps(&mut exec3, &mut db3, |deps| {
        assert!(matches!(
            m3.step_drain_pull(deps, Box::new(pull), PullFinishAction::FinalizeSync, None)
                .unwrap(),
            Some(SyncStepProgress::NeedHttp(_))
        ));
        let DocSyncPhase::DrainPull { sub, after } =
            std::mem::replace(&mut m3.phase, DocSyncPhase::Done)
        else {
            panic!("expected DrainPull phase");
        };
        assert!(matches!(
            m3.step_drain_pull(deps, sub, after, Some(Ok(json_ok_http(&epoch1_batch))))
                .unwrap(),
            Some(SyncStepProgress::NeedHttp(_))
        ));
        let DocSyncPhase::DrainPull { sub, after } =
            std::mem::replace(&mut m3.phase, DocSyncPhase::Done)
        else {
            panic!("expected DrainPull phase after refresh");
        };
        assert!(matches!(
            m3.step_drain_pull(deps, sub, after, Some(Ok(json_ok_http(&empty_pull_resp))))
                .unwrap(),
            Some(SyncStepProgress::Done(()))
        ));
    });
    assert_single_rewind_incident(&mut db3);
}

#[test]
fn after_409_repair_dedupes_with_link_set_rewind_and_write_error_preserves_pending() {
    let dir = TempTestDir::new("key-pin-409-and-err");
    let mut db = open_chacha_db(&dir, "pin.db", 0x54);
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
    assert_eq!(
        machine.budget.rewind_audit,
        RewindAuditState::Idle {
            recorded: Some((2, 1)),
        }
    );
    assert_single_rewind_incident(&mut db);

    // Following up with a rotating link-set yield matches the exact evidence-hash
    // incident ID and deduplicates to 1 row (`occurrence_count == 2`).
    let rotating_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "d".repeat(64),
        "predecessorBridge": {
            "predecessorEpoch": 1,
            "predecessorCommitment": "1".repeat(64),
        },
        "signedBundle": { "organizationId": "org-1" },
    });
    let parsed_rewind =
        crate::sync::document_link_set::parse_link_set_rewind_bundle(&rotating_bundle).unwrap();
    crate::sync::document_link_set::submit::record_link_set_rewind_for_document(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "doc-1",
        parsed_rewind,
        "2026-04-01T00:10:02.000Z",
    )
    .unwrap();
    let deduped = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(deduped.len(), 1);
    assert_eq!(deduped[0].occurrence_count, 2);
    let ev: Value = serde_json::from_str(&deduped[0].evidence_hashes_json).unwrap();
    assert_eq!(ev["serverContentKeyCommitment"], "1".repeat(64));

    // Failed rewind-incident write propagates and leaves `PendingLiveAudit` intact.
    let mut failing_db = FailIncidentInsert(db);
    let mut held_citations =
        crate::sync::proj::projections_citations::HeldProjectionCitations::default();
    let crypto = crate::blobs::PureRustBulkCrypto;
    let mut rng = TestRng(11);
    let mut m = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    m.doc_projection = Some(doc_projection_with_bundle(&bundle_json(1, "1")));
    m.budget.rewind_audit.note_live_projection();
    let mut deps = StepRuntimeDeps::<ConcreteStepPorts<_, _, _>> {
        exec: &mut exec,
        storage: &mut failing_db,
        blob_store: None,
        crypto: &crypto,
        rng: &mut rng,
        held_citations: &mut held_citations,
        editing_sessions: None,
        env: super::tests::test_env(),
    };
    let err = m.audit_pending_live_rewind(&mut deps).unwrap_err();
    assert!(matches!(err, SyncError::Repo(_)));
    assert_eq!(
        m.budget.rewind_audit,
        RewindAuditState::PendingLiveAudit { recorded: None }
    );
}

#[test]
fn live_epoch2_then_state_stale_refetch_epoch1_audits_rewind() {
    let (mut exec, live_epoch2, epoch1_batch) = signed_epoch1_doc_fixture();
    let dir = TempTestDir::new("key-pin-state-stale-rewind");
    let mut db = open_chacha_db(&dir, "pin.db", 0x55);
    seed_ref_doc(&mut db, &bundle_json(2, "a"));

    let mut machine = DocumentSyncStepMachine::new("documents", "loc-1", REF_DOC_ID);
    machine.doc_projection = Some(live_epoch2);
    machine.budget.rewind_audit.note_live_projection();
    with_step_deps(&mut exec, &mut db, |deps| {
        // First live projection is epoch 2 (no rewind yet).
        machine.audit_pending_live_rewind(deps).unwrap();
        assert_eq!(list_security_incidents(deps.storage, 10).unwrap().len(), 0);

        // Server then returns 409 document_sync_state_stale and serves epoch 1.
        let sub = Box::new(FetchVerifiedProjectionStep::document(REF_DOC_ID));
        assert!(
            machine
                .step_refresh_projection(deps, ProjectionRefreshKind::StateStale, sub, None)
                .unwrap()
                .is_some()
        );
        let DocSyncPhase::RefreshProjection { kind, sub } =
            std::mem::replace(&mut machine.phase, DocSyncPhase::Done)
        else {
            panic!("expected RefreshProjection phase");
        };
        assert!(
            machine
                .step_refresh_projection(deps, kind, sub, Some(Ok(json_ok_http(&epoch1_batch))))
                .unwrap()
                .is_none()
        );
        let _ = machine
            .enter_push_or_pull_pass(deps, PassEntry::Fresh)
            .unwrap();
    });
    assert_single_rewind_incident(&mut db);

    // Another live refetch of the same rewound epoch in the same pass must not
    // double-count the incident.
    assert!(machine.recorded_content_key_rewind());
    machine.doc_projection = Some(doc_projection_with_bundle(&bundle_json(1, "1")));
    with_step_deps(&mut exec, &mut db, |deps| {
        machine.budget.rewind_audit.note_live_projection();
        machine.audit_pending_live_rewind(deps).unwrap();
    });
    assert_single_rewind_incident(&mut db);
}

#[test]
fn commitment_mismatch_refresh_retries_on_change_and_surfaces_original_400_if_unchanged() {
    let (mut exec, _epoch2, epoch1_batch) = signed_epoch1_doc_fixture();
    let dir = TempTestDir::new("key-pin-comm-mismatch");
    let mut db = open_chacha_db(&dir, "pin.db", 0x56);
    seed_ref_doc(&mut db, &bundle_json(2, "a"));

    let orig_400 = || {
        SyncError::http_status(
            400,
            None,
            "Document update envelope does not commit to its epoch's content key".to_owned(),
            None,
            None,
        )
    };

    // Case 1: refreshed live projection differs from what was pushed -> retries Fresh.
    let mut m1 = DocumentSyncStepMachine::new("documents", "loc-1", REF_DOC_ID);
    with_step_deps(&mut exec, &mut db, |deps| {
        let kind = ProjectionRefreshKind::CommitmentMismatch {
            old_epoch: 2,
            old_commitment: "a".repeat(64),
            original_error: Box::new(orig_400()),
        };
        let sub = Box::new(FetchVerifiedProjectionStep::document(REF_DOC_ID));
        assert!(
            m1.step_refresh_projection(deps, kind, sub, None)
                .unwrap()
                .is_some()
        );
        let DocSyncPhase::RefreshProjection { kind, sub } =
            std::mem::replace(&mut m1.phase, DocSyncPhase::Done)
        else {
            panic!("expected RefreshProjection");
        };
        assert!(
            m1.step_refresh_projection(deps, kind, sub, Some(Ok(json_ok_http(&epoch1_batch))))
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            m1.phase,
            DocSyncPhase::StartPass(PassEntry::Fresh)
        ));
    });

    // Case 2: refreshed live projection has the exact same `(epoch, commitment)` ->
    // returns the original 400 without retrying.
    let mut m2 = DocumentSyncStepMachine::new("documents", "loc-1", REF_DOC_ID);
    let epoch1_comm =
        read_bundle_commitment(&m1.doc_projection.as_ref().unwrap()["contentKeyBundle"])
            .unwrap()
            .to_owned();
    with_step_deps(&mut exec, &mut db, |deps| {
        let kind = ProjectionRefreshKind::CommitmentMismatch {
            old_epoch: 1,
            old_commitment: epoch1_comm,
            original_error: Box::new(orig_400()),
        };
        let sub = Box::new(FetchVerifiedProjectionStep::document(REF_DOC_ID));
        assert!(
            m2.step_refresh_projection(deps, kind, sub, None)
                .unwrap()
                .is_some()
        );
        let DocSyncPhase::RefreshProjection { kind, sub } =
            std::mem::replace(&mut m2.phase, DocSyncPhase::Done)
        else {
            panic!("expected RefreshProjection");
        };
        let err = m2
            .step_refresh_projection(deps, kind, sub, Some(Ok(json_ok_http(&epoch1_batch))))
            .unwrap_err();
        assert!(matches!(err, SyncError::HttpStatus(ref h) if h.status == 400));
    });
}
