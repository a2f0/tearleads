use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, StoragePort};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::{encode_base64, export_updates_since};
use crate::sync::SyncError;
use crate::sync::document_stale_heal::is_content_key_bundle_stale;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::projections_citations::HeldProjectionCitations;
use crate::sync::step_doc::{DocumentSyncStepMachine, PassEntry};
use crate::sync::step_doc_push::RewindAuditState;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db, seed_document_stub};

use super::*;

pub(super) fn bundle_json(epoch: u32, fill: &str) -> Value {
    json!({
        "contentKeyEpoch": epoch,
        "contentKeyCommitment": fill.repeat(64),
        "linkSetManifestHash": "m-current",
        "targetHash": "target-current",
        "targets": [],
    })
}

pub(super) fn seed_doc_row(db: &mut impl StoragePort, local_id: &str, bundle: Option<&Value>) {
    seed_document_stub(db, "documents", local_id, "doc-1");
    if let Some(bundle) = bundle {
        write_pinned_content_key_bundle(db, "documents", local_id, bundle).unwrap();
    }
}

pub(super) fn doc_projection_with_bundle(bundle: &Value) -> Value {
    json!({
        "documentManifest": {
            "manifestHash": "m-current",
            "state": {
                "organizationId": "org-1",
                "linkedContainerIds": ["c-1"],
            }
        },
        "documentManifestHistory": [{ "manifestHash": "m-stale" }, { "manifestHash": "m-current" }],
        "contentKeyBundle": bundle,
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

pub(super) fn make_test_exec() -> DefaultSyncLaneExecutor {
    let (pk, sk) = ml_dsa87_keygen(&[0x42; 32]).unwrap();
    let author = ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "u-1".to_owned(),
        signer_device_id: "d-1".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    };
    DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "documents", 7)
}

pub(super) fn test_env() -> StepHttpEnv<'static> {
    StepHttpEnv {
        api_origin: "https://api.tearleads.test",
        bearer_token: Some("tok"),
        now_ms: 1_775_002_020_000,
        now_iso: "2026-04-01T00:07:00.000Z",
    }
}

pub(super) fn queue_one_edit(db: &mut impl StoragePort, local_id: &str) {
    let doc = loro::LoroDoc::new();
    doc.get_text("content").insert(0, "edit").unwrap();
    doc.commit();
    let update_b64 = encode_base64(&export_updates_since(&doc, None).unwrap());
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: "u-1".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: update_b64,
            created_at: "2026-04-01T00:06:00.000Z".to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "upd-1".to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

pub(super) fn with_step_deps<S: StoragePort, R>(
    exec: &mut DefaultSyncLaneExecutor,
    db: &mut S,
    f: impl FnOnce(&mut StepRuntimeDeps<'_, ConcreteStepPorts<S, PureRustBulkCrypto, TestRng>>) -> R,
) -> R {
    let mut held_citations = HeldProjectionCitations::default();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(11);
    let mut deps = StepRuntimeDeps::<ConcreteStepPorts<_, _, _>> {
        exec,
        storage: db,
        blob_store: None,
        crypto: &crypto,
        rng: &mut rng,
        held_citations: &mut held_citations,
        editing_sessions: None,
        env: test_env(),
    };
    f(&mut deps)
}

fn assert_is_key_epoch_reuse(err: &SyncError) {
    assert!(
        matches!(err, SyncError::ContentKeyEpochPinConflict(_)),
        "expected ContentKeyEpochPinConflict, got {err:?}"
    );
}

#[test]
fn conflicting_same_epoch_commitment_keeps_pin_refuses_push_and_records_key_epoch_reuse() {
    let dir = TempTestDir::new("key-pin-reuse");
    let mut db = open_chacha_db(&dir, "pin.db", 0x31);
    let pinned_comm = "a".repeat(64);
    let server_comm = "b".repeat(64);
    let pinned_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": pinned_comm,
    });
    let server_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": server_comm,
    });
    seed_doc_row(&mut db, "loc-1", Some(&pinned_bundle));

    let (effective, comm, conflict) = resolve_effective_pull_bundle(
        &mut db,
        "documents",
        "loc-1",
        &server_bundle,
        2,
        &server_comm,
    )
    .unwrap();
    assert_eq!(effective, pinned_bundle);
    assert_eq!(comm, pinned_comm);
    let conflict = conflict.expect("expected conflicting commitment");
    assert_eq!(conflict.pinned_commitment, pinned_comm);
    assert_eq!(conflict.server_commitment, server_comm);

    // Pull persistence must not overwrite an already-pinned epoch.
    assert!(
        !persist_content_key_bundle_if_newer(&mut db, "documents", "loc-1", &server_bundle)
            .unwrap()
    );
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(pinned_bundle)
    );

    // Outgoing push under the conflicting server bundle must also be refused.
    let proj = doc_projection_with_bundle(&server_bundle);
    let push_err = assert_push_bundle_matches_pin(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &proj,
        "2026-04-01T00:05:00.000Z",
    )
    .unwrap_err();
    assert_is_key_epoch_reuse(&push_err);
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "key_epoch_reuse");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_EPOCH_OP);
    assert_eq!(incidents[0].object_kind, "document");
    assert_eq!(incidents[0].object_id.as_deref(), Some("doc-1"));
    assert_eq!(incidents[0].organization_id.as_deref(), Some("org-1"));
    assert!(incidents[0].evidence_hashes_json.contains(&pinned_comm));
    assert!(incidents[0].evidence_hashes_json.contains(&server_comm));
}

#[test]
fn epoch_rewind_keeps_pin_until_writer_heal_replaces_even_multi_rotation_pin() {
    let dir = TempTestDir::new("key-pin-rewind");
    let mut db = open_chacha_db(&dir, "pin.db", 0x32);
    let epoch3_old = bundle_json(3, "c");
    let epoch1_server = bundle_json(1, "1");
    let epoch3_next = bundle_json(3, "d");
    seed_doc_row(&mut db, "loc-1", Some(&epoch3_old));

    let proj1 = doc_projection_with_bundle(&epoch1_server);
    audit_pinned_content_key_rewind(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &proj1,
        "2026-04-01T00:06:00.000Z",
    )
    .unwrap();
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);

    let (_, comm, conflict) = resolve_effective_pull_bundle(
        &mut db,
        "documents",
        "loc-1",
        &epoch3_next,
        3,
        &"d".repeat(64),
    )
    .unwrap();
    assert_eq!(comm, "c".repeat(64));
    assert!(conflict.is_some());

    let epoch2_healed = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "e".repeat(64),
    });
    persist_healed_content_key_bundle(&mut db, "documents", "loc-1", &epoch2_healed).unwrap();
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(epoch2_healed)
    );
    let (_, next_comm, next_conflict) = resolve_effective_pull_bundle(
        &mut db,
        "documents",
        "loc-1",
        &epoch3_next,
        3,
        &"d".repeat(64),
    )
    .unwrap();
    assert_eq!(next_comm, "d".repeat(64));
    assert!(next_conflict.is_none());
}

fn run_fresh_prepare(
    machine: &mut DocumentSyncStepMachine,
    exec: &mut DefaultSyncLaneExecutor,
    db: &mut impl StoragePort,
    held_citations: &mut HeldProjectionCitations,
) -> bool {
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(9);
    let mut deps = StepRuntimeDeps::<ConcreteStepPorts<_, _, _>> {
        exec,
        storage: db,
        blob_store: None,
        crypto: &crypto,
        rng: &mut rng,
        held_citations,
        editing_sessions: None,
        env: test_env(),
    };
    machine.prepare_fresh_pass_entry(&mut deps).unwrap()
}

#[test]
fn cached_lower_epoch_projection_skips_false_rollback_and_live_rewind_audits_once() {
    let dir = TempTestDir::new("key-pin-cached");
    let mut db = open_chacha_db(&dir, "pin.db", 0x33);
    let epoch2_pin = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "a".repeat(64),
    });
    let epoch1_proj = doc_projection_with_bundle(&json!({
        "contentKeyEpoch": 1,
        "contentKeyCommitment": "1".repeat(64),
    }));
    seed_doc_row(&mut db, "loc-1", Some(&epoch2_pin));
    let mut exec = make_test_exec();
    let mut held_citations = HeldProjectionCitations::default();

    let mut cached_machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    cached_machine.doc_projection = Some(epoch1_proj.clone());
    cached_machine.budget.rewind_audit = RewindAuditState::CachedProjection;
    assert!(run_fresh_prepare(
        &mut cached_machine,
        &mut exec,
        &mut db,
        &mut held_citations
    ));
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);

    let mut server_machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    server_machine.doc_projection = Some(epoch1_proj);
    server_machine.budget.rewind_audit.note_live_projection();
    for _ in 0..2 {
        assert!(run_fresh_prepare(
            &mut server_machine,
            &mut exec,
            &mut db,
            &mut held_citations
        ));
    }
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
    assert_eq!(incidents[0].occurrence_count, 1);
}

#[test]
fn stale_and_conflicting_bundle_is_refused_before_stale_heal_push() {
    let dir = TempTestDir::new("key-pin-stale-conflict");
    let mut db = open_chacha_db(&dir, "pin.db", 0x34);
    let pinned_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "a".repeat(64),
        "linkSetManifestHash": "m-old",
    });
    let stale_conflicting_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "b".repeat(64),
        "linkSetManifestHash": "m-stale",
        "targetHash": "target-stale",
        "targets": [],
    });
    seed_doc_row(&mut db, "loc-1", Some(&pinned_bundle));
    queue_one_edit(&mut db, "loc-1");

    let proj = doc_projection_with_bundle(&stale_conflicting_bundle);
    assert!(is_content_key_bundle_stale(&proj).unwrap());

    let mut exec = make_test_exec();
    let mut machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    machine.doc_projection = Some(proj);
    machine.budget.write_access_checked = true;

    let err = with_step_deps(&mut exec, &mut db, |deps| {
        machine
            .enter_push_or_pull_pass(deps, PassEntry::AfterRepair)
            .unwrap_err()
    });
    assert_is_key_epoch_reuse(&err);
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(pinned_bundle)
    );
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "key_epoch_reuse");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_EPOCH_OP);
}

#[test]
fn pending_self_authored_rotation_survives_lost_response_while_rejecting_attacker() {
    let dir = TempTestDir::new("key-pin-pending");
    let mut db = open_chacha_db(&dir, "pin.db", 0x35);
    let pinned_comm = "a".repeat(64);
    let own_heal_comm = "b".repeat(64);
    let attacker_comm = "f".repeat(64);
    let pinned_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": pinned_comm,
    });
    let own_heal_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": own_heal_comm,
    });
    let attacker_bundle = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": attacker_comm,
    });
    seed_doc_row(&mut db, "loc-1", Some(&pinned_bundle));

    // Record self-authored rotation before POST; pin keeps `pinned_comm` at top level.
    record_pending_self_authored_bundle(&mut db, "documents", "loc-1", &own_heal_bundle).unwrap();

    // An attacker serving a third commitment at epoch 2 is still caught, and
    // `_pendingSelfAuthored` never leaks into the effective pull bundle.
    let (effective, comm, conflict) = resolve_effective_pull_bundle(
        &mut db,
        "documents",
        "loc-1",
        &attacker_bundle,
        2,
        &attacker_comm,
    )
    .unwrap();
    assert_eq!(effective, pinned_bundle);
    assert!(effective.get(PENDING_SELF_AUTHORED_FIELD).is_none());
    assert_eq!(comm, pinned_comm);
    assert!(conflict.is_some());

    // When retry observes the server committed our own `own_heal_bundle`, it
    // promotes cleanly to the committed pin with zero key_epoch_reuse incidents.
    let own_proj = doc_projection_with_bundle(&own_heal_bundle);
    assert_push_bundle_matches_pin(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &own_proj,
        "2026-04-01T00:08:00.000Z",
    )
    .unwrap();
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(own_heal_bundle)
    );
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);
}

struct FailingPinWriteStorage<S> {
    inner: S,
}

impl<S: StoragePort> StoragePort for FailingPinWriteStorage<S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if query
            .sql
            .contains("UPDATE \"documents\" SET content_key_bundle")
        {
            return Err(PortError::Io("simulated write error".to_owned()));
        }
        self.inner.exec(query)
    }
}

#[test]
fn pin_storage_write_errors_propagate_instead_of_silently_succeeding() {
    let dir = TempTestDir::new("key-pin-write-err");
    let mut db = open_chacha_db(&dir, "pin.db", 0x36);
    let epoch2 = bundle_json(2, "a");
    let epoch3 = bundle_json(3, "b");
    seed_doc_row(&mut db, "loc-1", Some(&epoch2));

    let mut failing = FailingPinWriteStorage { inner: db };
    assert!(matches!(
        persist_content_key_bundle_if_newer(&mut failing, "documents", "loc-1", &epoch3),
        Err(SyncError::Port(_))
    ));
    assert!(matches!(
        persist_healed_content_key_bundle(&mut failing, "documents", "loc-1", &epoch3),
        Err(SyncError::Port(_))
    ));
    assert!(matches!(
        record_pending_self_authored_bundle(&mut failing, "documents", "loc-1", &epoch2),
        Err(SyncError::Port(_))
    ));
}
