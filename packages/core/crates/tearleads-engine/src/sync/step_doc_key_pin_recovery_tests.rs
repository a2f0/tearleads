use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::{encode_base64, export_updates_since};
use crate::sync::SyncError;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::projections_citations::HeldProjectionCitations;
use crate::sync::step_doc::{DocSyncPhase, DocumentSyncStepMachine, PassEntry};
use crate::sync::step_doc_push::RewindAuditState;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::sync::step_projection_checkpoints::record_keying_security_incident;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db, seed_document_stub};

use super::*;

fn bundle(epoch: u32, fill: &str) -> Value {
    json!({
        "contentKeyEpoch": epoch,
        "contentKeyCommitment": fill.repeat(64),
        "linkSetManifestHash": "m-current",
        "targetHash": "target-current",
        "targets": [],
    })
}

fn projection(ckb: &Value) -> Value {
    json!({
        "documentManifest": {
            "manifestHash": "m-current",
            "state": {
                "organizationId": "org-1",
                "linkedContainerIds": ["c-1"],
            }
        },
        "documentManifestHistory": [{ "manifestHash": "m-current" }],
        "contentKeyBundle": ckb,
        "documentKekTargets": {
            "documentKeyTargetHash": "target-current",
            "linkSetManifestHash": "m-current",
            "targets": [],
        },
        "authorizingContainerPaths": [{
            "path": [{
                "manifestHash": "cm-1",
                "state": {
                    "containerId": "c-1",
                    "containerKeyEpochId": "ke-1",
                    "containerKeyPublicKey": "pk-1",
                    "referencedPrincipalHeads": [],
                },
            }],
            "containerKeks": [{
                "containerId": "c-1",
                "containerKeyEpochId": "ke-1",
                "containerKeyEpoch": 1,
                "isCurrent": true,
            }],
        }],
    })
}

fn make_exec() -> DefaultSyncLaneExecutor {
    let (pk, sk) = ml_dsa87_keygen(&[0x55; 32]).unwrap();
    let author = ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "u-1".to_owned(),
        signer_device_id: "d-1".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    };
    DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "documents", 9)
}

fn env() -> StepHttpEnv<'static> {
    StepHttpEnv {
        api_origin: "https://api.tearleads.test",
        bearer_token: Some("tok"),
        now_ms: 1_775_002_030_000,
        now_iso: "2026-04-01T00:10:00.000Z",
    }
}

fn queue_one_edit(db: &mut impl StoragePort, local_id: &str) {
    let doc = loro::LoroDoc::new();
    doc.get_text("content").insert(0, "hello").unwrap();
    doc.commit();
    let update_b64 = encode_base64(&export_updates_since(&doc, None).unwrap());
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: "u-rec-1".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: update_b64,
            created_at: "2026-04-01T00:09:00.000Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "upd-rec-1".to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

#[test]
fn pending_marker_survives_more_than_four_transport_failures_and_cached_lag_refetches_live() {
    let dir = TempTestDir::new("key-pin-many-retries");
    let mut db = open_chacha_db(&dir, "pin.db", 0x41);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    let old_pin = bundle(2, "a");
    write_pinned_content_key_bundle(&mut db, "documents", "loc-1", &old_pin).unwrap();

    // First post commits `2'` on the server, then its 200 response is lost.
    let committed_heal = bundle(2, "b");
    record_pending_self_authored_bundle(&mut db, "documents", "loc-1", &committed_heal).unwrap();

    // Follow with 6 failed retries that each record another pending marker;
    // the earliest committed marker MUST NOT be silently evicted.
    for fill in ["1", "2", "3", "4", "5", "6"] {
        let retry_bundle = bundle(2, fill);
        record_pending_self_authored_bundle(&mut db, "documents", "loc-1", &retry_bundle).unwrap();
    }

    // A cached epoch-1 projection must be dropped in favor of a live fetch so
    // retries never spin against stale cached state.
    let mut exec = make_exec();
    let stale_proj = projection(&bundle(1, "0"));
    exec.insert_verified_doc_projection("doc-1".to_owned(), stale_proj.clone());
    let mut held_citations = HeldProjectionCitations::default();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(21);
    let mut deps = StepRuntimeDeps::<ConcreteStepPorts<_, _, _>> {
        exec: &mut exec,
        storage: &mut db,
        blob_store: None,
        crypto: &crypto,
        rng: &mut rng,
        held_citations: &mut held_citations,
        editing_sessions: None,
        env: env(),
    };
    let machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    assert!(
        machine
            .should_drop_held_projection(&mut deps, true, false, &stale_proj)
            .unwrap()
    );
    assert!(deps.exec.verified_doc_projections.get("doc-1").is_none());

    // When the live fetch observes our committed `2'`, reconciliation succeeds
    // with zero false `key_epoch_reuse` incidents and wipes all pending markers.
    let live_proj = projection(&committed_heal);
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
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    queue_one_edit(&mut db, "loc-1");
    let pinned = bundle(2, "a");
    let conflicting = bundle(2, "b");
    write_pinned_content_key_bundle(&mut db, "documents", "loc-1", &pinned).unwrap();

    let conflict_proj = projection(&conflicting);
    let mut exec = make_exec();
    exec.insert_verified_doc_projection("doc-1".to_owned(), conflict_proj.clone());
    let mut held_citations = HeldProjectionCitations::default();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(22);
    let mut deps = StepRuntimeDeps::<ConcreteStepPorts<_, _, _>> {
        exec: &mut exec,
        storage: &mut db,
        blob_store: None,
        crypto: &crypto,
        rng: &mut rng,
        held_citations: &mut held_citations,
        editing_sessions: None,
        env: env(),
    };

    // 1) A cached conflicting projection must be dropped & evicted so a later
    //    sync asks the live server instead of refusing from cache.
    let mut probe = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    assert!(
        probe
            .should_drop_held_projection(&mut deps, true, false, &conflict_proj)
            .unwrap()
    );
    assert!(deps.exec.verified_doc_projections.get("doc-1").is_none());

    // 2) Live push refusal evicts any cached entry AND skips duplicate generic
    //    `document.sync` recording in `record_keying_security_incident`.
    deps.exec
        .insert_verified_doc_projection("doc-1".to_owned(), conflict_proj.clone());
    probe.doc_projection = Some(conflict_proj);
    probe.budget.write_access_checked = true;
    let err = probe
        .enter_push_or_pull_pass(&mut deps, PassEntry::AfterRepair)
        .unwrap_err();
    assert!(
        matches!(
            err,
            SyncError::Keying(ref r)
                if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::KeyEpochReuse))
        ),
        "expected KeyEpochReuse, got {err:?}"
    );
    assert!(deps.exec.verified_doc_projections.get("doc-1").is_none());

    record_keying_security_incident(
        deps.storage,
        Some("https://api.tearleads.test"),
        "document.sync",
        "document",
        Some("doc-1"),
        None,
        &err,
        "2026-04-01T00:10:00.000Z",
    );
    let incidents = list_security_incidents(deps.storage, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "key_epoch_reuse");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_EPOCH_OP);

    // 3) Once the server is repaired back to the pinned bundle, pushing no
    //    longer hits a pin conflict.
    let repaired_proj = projection(&pinned);
    assert_push_bundle_matches_pin(
        deps.storage,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &repaired_proj,
        "2026-04-01T00:10:05.000Z",
    )
    .unwrap();
}

#[test]
fn after_409_repair_entry_still_audits_pending_live_rewind_once() {
    let dir = TempTestDir::new("key-pin-409-audit");
    let mut db = open_chacha_db(&dir, "pin.db", 0x43);
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    write_pinned_content_key_bundle(&mut db, "documents", "loc-1", &bundle(2, "a")).unwrap();

    let mut exec = make_exec();
    let mut held_citations = HeldProjectionCitations::default();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(23);
    let mut deps = StepRuntimeDeps::<ConcreteStepPorts<_, _, _>> {
        exec: &mut exec,
        storage: &mut db,
        blob_store: None,
        crypto: &crypto,
        rng: &mut rng,
        held_citations: &mut held_citations,
        editing_sessions: None,
        env: env(),
    };

    let mut machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    machine.doc_projection = Some(projection(&bundle(1, "1")));
    machine.budget.rewind_audit.note_live_projection();
    let _ = machine
        .enter_push_or_pull_pass(&mut deps, PassEntry::After409Repair)
        .unwrap();
    assert!(matches!(machine.phase, DocSyncPhase::DrainPull { .. }));
    assert_eq!(machine.budget.rewind_audit, RewindAuditState::Audited);
    let incidents = list_security_incidents(deps.storage, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
}
