use tearleads_client::ports::{HttpHeader, HttpResponse, PortError, SqlQuery, SqlQueryResult};
use tearleads_client::repos::incidents::list_security_incidents;

use crate::sync::SyncError;
use crate::sync::document_sync_types::WriterKeyIdentity;
use crate::sync::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry, PullFinishAction};
use crate::sync::step_doc_pull::{DrainPullPagesStep, PullPhase};
use crate::sync::step_doc_push::RewindAuditState;
use crate::sync::step_doc_refused::WriteAccessCheck;
use crate::sync::step_http::{ConcreteStepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::step_machine_repair_fixture::{TestActor, build_stale_ancestor_repair_sequence};
use crate::sync::step_projection::FetchVerifiedProjectionStep;
use crate::sync::step_repair::{RepairDocumentAncestorsStep, RepairPhase};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

use super::tests::{
    bundle_json, doc_projection_with_bundle, make_test_exec, seed_doc_row, with_step_deps,
};
use super::*;

const REF_ORG_ID: &str = "11111111-2222-4333-8444-555555555555";
const REF_USER_ID: &str = "44444444-5555-4666-8777-888888888888";
const REF_DEV_ID: &str = "55555555-6666-4777-8888-999999999999";
const REF_DOC_ID: &str = "33333333-4444-4555-8666-777777777777";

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

struct FailIncidentInsert<S>(S);

impl<S: StoragePort> StoragePort for FailIncidentInsert<S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query.sql.contains("INSERT INTO \"security_incidents\"") {
            return Err(PortError::Io("simulated incident write failure".to_owned()));
        }
        self.0.exec(query)
    }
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
fn predecessor_bridge_conflict_blocks_higher_epoch_and_incident_failure_keeps_pending_audit() {
    let dir = TempTestDir::new("key-pin-bridge-and-err");
    let mut db = open_chacha_db(&dir, "pin.db", 0x54);
    let pinned2 = bundle_json(2, "a");
    seed_doc_row(&mut db, "loc-1", Some(&pinned2));

    // Epoch-3 bundle bridging from a DIFFERENT epoch-2 commitment (`b`) must be
    // rejected as `key_epoch_reuse` and must not overwrite the local epoch-2 pin.
    let forked_ep3 = json!({
        "contentKeyEpoch": 3,
        "contentKeyCommitment": "c".repeat(64),
        "predecessorBridge": {
            "predecessorEpoch": 2,
            "predecessorCommitment": "b".repeat(64),
        },
    });
    assert!(
        !persist_content_key_bundle_if_newer(&mut db, "documents", "loc-1", &forked_ep3).unwrap()
    );
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(pinned2)
    );
    let err = assert_push_bundle_matches_pin(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &doc_projection_with_bundle(&forked_ep3),
        "2026-04-01T00:10:00.000Z",
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::ContentKeyEpochPinConflict(ref c) if c.epoch == 2));

    // Honest epoch-3 bundle bridging from pinned `(2, a)` succeeds and advances pin.
    let honest_ep3 = json!({
        "contentKeyEpoch": 3,
        "contentKeyCommitment": "d".repeat(64),
        "predecessorBridge": {
            "predecessorEpoch": 2,
            "predecessorCommitment": "a".repeat(64),
        },
    });
    assert_push_bundle_matches_pin(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &doc_projection_with_bundle(&honest_ep3),
        "2026-04-01T00:10:01.000Z",
    )
    .unwrap();
    assert!(
        persist_content_key_bundle_if_newer(&mut db, "documents", "loc-1", &honest_ep3).unwrap()
    );

    // Failed rewind-incident write propagates and leaves `PendingLiveAudit` intact.
    let mut failing_db = FailIncidentInsert(db);
    let mut exec = make_test_exec();
    let mut held_citations = crate::sync::projections_citations::HeldProjectionCitations::default();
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
    assert_eq!(m.budget.rewind_audit, RewindAuditState::PendingLiveAudit);
}
