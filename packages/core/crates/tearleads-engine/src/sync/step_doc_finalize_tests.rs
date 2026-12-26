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
        &DocumentRecord {
            app_kind: "notes".to_owned(),
            local_id: "loc-1".to_owned(),
            document_id: Some("doc-1".to_owned()),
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
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: initial_failure,
            updated_at: NOW_ISO.to_owned(),
        },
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
    let mut exec = DefaultSyncLaneExecutor::new(author, caller_keys, "notes", 7);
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
    machine.doc_projection = Some(json!({
        "documentId": "doc-1",
        "organizationId": "org-1",
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": "mh-1",
            "state": { "documentId": "doc-1", "organizationId": "org-1", "epoch": 1 },
        },
    }));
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
