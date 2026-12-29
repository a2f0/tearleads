//! What the end of a document sync does to a recorded failure.

use serde_json::json;
use tearleads_client::repos::documents::{
    BLOB_BYTES_MISSING_REFUSAL_CODE, DocumentRecord, DocumentSyncFailure, get_document,
    upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::projections_citations::HeldProjectionCitations;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::test_support::TestRng;

const NOW_ISO: &str = "2026-12-16T00:00:00.000Z";

fn make_test_exec(app_kind: &str) -> DefaultSyncLaneExecutor {
    let (pk, sk) = ml_dsa87_keygen(&[0x42; 32]).unwrap();
    let author = ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "u-1".to_owned(),
        signer_device_id: "dev-1".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    };
    let caller_keys = CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: StringMap::new(),
        group_secret_keys_by_epoch_id: StringMap::new(),
    };
    DefaultSyncLaneExecutor::new(author, caller_keys, app_kind, 7)
}

fn minimal_doc_projection(doc_id: &str) -> serde_json::Value {
    json!({
        "documentId": doc_id,
        "organizationId": "org-1",
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": "mh-1",
            "state": { "documentId": doc_id, "organizationId": "org-1", "epoch": 1 },
        },
    })
}

fn make_doc_record(
    app_kind: &str,
    local_id: &str,
    doc_id: &str,
    snapshot_end_version: String,
    sync_failure: DocumentSyncFailure,
) -> DocumentRecord {
    DocumentRecord {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        document_id: Some(doc_id.to_owned()),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: "admin".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version,
        restored_from_backup: false,
        sync_failure,
        updated_at: NOW_ISO.to_owned(),
    }
}

fn run_finalize_case(
    failure_code: &str,
    pull_only: bool,
    with_queued_update: bool,
) -> DocumentSyncFailure {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    let initial_failure = DocumentSyncFailure::Failed {
        code: Some(failure_code.to_owned()),
        message: "queued edit refused".to_owned(),
        attempted_at: NOW_ISO.to_owned(),
    };
    let _ = upsert_document(
        &mut db,
        &make_doc_record("notes", "loc-1", "doc-1", String::new(), initial_failure),
    )
    .unwrap();
    if with_queued_update {
        append_history_updates(
            &mut db,
            &[DocumentHistoryUpdate {
                id: "local:upd-1".to_owned(),
                app_kind: "notes".to_owned(),
                local_id: "loc-1".to_owned(),
                update_data: "AAAA".to_owned(),
                created_at: NOW_ISO.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: "upd-1".to_owned(),
                    partial: None,
                    rekey_count: 0,
                },
            }],
        )
        .unwrap();
    }
    let mut exec = make_test_exec("notes");
    let mut held = HeldProjectionCitations::default();
    let mut rng = TestRng(9);
    let env = StepHttpEnv {
        api_origin: "https://api.example",
        bearer_token: Some("tok"),
        now_ms: 1_775_520_000_000,
        now_iso: NOW_ISO,
    };
    let mut machine =
        DocumentSyncStepMachine::new("notes", "loc-1", "doc-1").with_pull_only(pull_only);
    machine.doc_projection = Some(minimal_doc_projection("doc-1"));
    let mut deps =
        StepRuntimeDeps::<ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>> {
            exec: &mut exec,
            storage: &mut db,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            blob_store: None,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };
    machine.finalize_sync(&mut deps).unwrap();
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

fn with_test_step_deps<T>(
    db: &mut NativeSqliteConnection,
    app_kind: &str,
    rng_seed: u8,
    f: impl FnOnce(
        &mut StepRuntimeDeps<
            '_,
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        >,
    ) -> T,
) -> T {
    let mut exec = make_test_exec(app_kind);
    let mut held = HeldProjectionCitations::default();
    let mut rng = TestRng(rng_seed);
    let mut deps =
        StepRuntimeDeps::<ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>> {
            exec: &mut exec,
            storage: db,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            blob_store: None,
            held_citations: &mut held,
            editing_sessions: None,
            env: StepHttpEnv {
                api_origin: "https://api.example",
                bearer_token: Some("tok"),
                now_ms: 1_775_520_000_000,
                now_iso: NOW_ISO,
            },
        };
    f(&mut deps)
}

#[test]
fn read_only_pull_runs_adopted_seed_check_before_finalizing() {
    use tearleads_client::repos::history::{
        DocumentHistoryCheckpoint, save_history_checkpoint_cas,
    };

    use crate::crdt::document_shape::{initialize_document_kind, write_seed_tag};
    use crate::crdt::{
        create_document_with_peer_id, encode_base64, encode_version_vector,
        export_full_history_snapshot, export_updates_since,
    };
    use crate::sync::step_doc::{DocSyncPhase, PassEntry, PullFinishAction};

    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    let doc = create_document_with_peer_id(11).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    write_seed_tag(&doc, "seed-tag-readonly").unwrap();
    let vv = encode_version_vector(&doc);
    let snap = export_full_history_snapshot(&doc).unwrap();
    let upd = export_updates_since(&doc, None).unwrap();

    let _ = upsert_document(
        &mut db,
        &make_doc_record(
            "documents",
            "loc-seed",
            "doc-seed",
            vv.clone(),
            DocumentSyncFailure::None,
        ),
    )
    .unwrap();
    assert!(
        save_history_checkpoint_cas(
            &mut db,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: "loc-seed".to_owned(),
                snapshot: encode_base64(&snap),
                end_version_vector: vv,
                revision: "seed-v1".to_owned(),
                updated_at: NOW_ISO.to_owned(),
            },
            None,
        )
        .unwrap()
    );
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "seed-init:upd-1".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: "loc-seed".to_owned(),
            update_data: encode_base64(&upd),
            created_at: NOW_ISO.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "upd-1".to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    let mut machine =
        DocumentSyncStepMachine::new("documents", "loc-seed", "doc-seed").with_pull_only(true);
    machine.doc_projection = Some(minimal_doc_projection("doc-seed"));
    let _ = with_test_step_deps(&mut db, "documents", 9, |deps| {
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
    use crate::sync::step_doc_pull::DrainPullPagesStep;
    use crate::sync::step_doc_verify::VerifyStopReason;

    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    let mut machine = DocumentSyncStepMachine::new("documents", "loc-stalled", "doc-stalled");
    machine.doc_projection = Some(minimal_doc_projection("doc-stalled"));
    let mut sub = DrainPullPagesStep::verify_raw(
        "documents".to_owned(),
        "loc-stalled".to_owned(),
        "doc-stalled".to_owned(),
        minimal_doc_projection("doc-stalled"),
    );
    let verify = sub.verify.as_mut().unwrap();
    verify.stop_reason = Some(VerifyStopReason::Rejected);
    verify.page_cursor = Some("cur-repeat".to_owned());
    let err = with_test_step_deps(&mut db, "documents", 10, |deps| {
        machine.finish_adopted_seed_reconcile(deps, &mut sub, "seed-tag-stalled")
    })
    .unwrap_err();
    assert!(
        matches!(err, SyncError::Protocol(ref msg) if msg.contains("stalled before confirming")),
        "expected stalled Protocol error, got {err:?}"
    );
}
