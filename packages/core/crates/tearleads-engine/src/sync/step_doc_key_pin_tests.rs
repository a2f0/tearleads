use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::projections_citations::HeldProjectionCitations;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_doc_push::RewindAuditState;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db, seed_document_stub};

use super::*;

fn seed_doc_row(db: &mut impl StoragePort, local_id: &str, bundle: Option<&Value>) {
    seed_document_stub(db, "documents", local_id, "doc-1");
    if let Some(bundle) = bundle {
        write_pinned_content_key_bundle(db, "documents", local_id, bundle);
    }
}

fn doc_projection_with_bundle(bundle: &Value) -> Value {
    json!({
        "documentManifest": {
            "state": {
                "organizationId": "org-1",
                "linkedContainerIds": ["c-1"],
            }
        },
        "contentKeyBundle": bundle,
    })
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
    );
    assert_eq!(effective, pinned_bundle);
    assert_eq!(comm, pinned_comm);
    let conflict = conflict.expect("expected conflicting commitment");
    assert_eq!(conflict.pinned_commitment, pinned_comm);
    assert_eq!(conflict.server_commitment, server_comm);

    // Pull persistence must not overwrite an already-pinned epoch.
    assert!(!persist_content_key_bundle_if_newer(
        &mut db,
        "documents",
        "loc-1",
        &server_bundle
    ));
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1"),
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
    assert!(matches!(
        push_err,
        SyncError::Keying(ref r)
            if matches!(r.kind, KeyingRefusalKind::Verification(KeyingVerificationCode::KeyEpochReuse))
    ));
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
    let epoch3_old = json!({
        "contentKeyEpoch": 3,
        "contentKeyCommitment": "c".repeat(64),
    });
    let epoch1_server = json!({
        "contentKeyEpoch": 1,
        "contentKeyCommitment": "1".repeat(64),
    });
    let epoch3_next = json!({
        "contentKeyEpoch": 3,
        "contentKeyCommitment": "d".repeat(64),
    });
    seed_doc_row(&mut db, "loc-1", Some(&epoch3_old));

    // Server serving epoch 1 after epoch 3 records a rewind incident,
    // and MUST NOT clear the pinned epoch-3 commitment.
    let proj1 = doc_projection_with_bundle(&epoch1_server);
    audit_pinned_content_key_rewind(
        &mut db,
        "https://api.tearleads.test",
        "documents",
        "loc-1",
        "doc-1",
        &proj1,
        "2026-04-01T00:06:00.000Z",
    );
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
    assert_eq!(incidents[0].object_id.as_deref(), Some("doc-1"));

    // Pin survived the epoch-1 observation, so a follow-up conflicting
    // epoch-3 bundle is still detected as key_epoch_reuse.
    let (_, comm, conflict) = resolve_effective_pull_bundle(
        &mut db,
        "documents",
        "loc-1",
        &epoch3_next,
        3,
        &"d".repeat(64),
    );
    assert_eq!(comm, "c".repeat(64));
    assert!(conflict.is_some());

    // When a restore dropped two rotations (pin 3 -> server 1) and the
    // active writer commits its own freshly healed epoch-2 bundle,
    // persist_healed_content_key_bundle replaces pin 3 with epoch 2 so a
    // subsequent epoch-3 rotation from another device does not self-quarantine.
    let epoch2_healed = json!({
        "contentKeyEpoch": 2,
        "contentKeyCommitment": "e".repeat(64),
    });
    persist_healed_content_key_bundle(&mut db, "documents", "loc-1", &epoch2_healed);
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1"),
        Some(epoch2_healed)
    );
    let (_, next_comm, next_conflict) = resolve_effective_pull_bundle(
        &mut db,
        "documents",
        "loc-1",
        &epoch3_next,
        3,
        &"d".repeat(64),
    );
    assert_eq!(next_comm, "d".repeat(64));
    assert!(next_conflict.is_none());
}

fn run_fresh_prepare(
    machine: &mut DocumentSyncStepMachine,
    exec: &mut DefaultSyncLaneExecutor,
    db: &mut impl StoragePort,
    held_citations: &mut HeldProjectionCitations,
    env: StepHttpEnv<'_>,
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
        env,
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

    let (pk, sk) = ml_dsa87_keygen(&[0x42; 32]).unwrap();
    let author = ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "u-1".to_owned(),
        signer_device_id: "d-1".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    };
    let mut exec =
        DefaultSyncLaneExecutor::new(author, CallerUnwrapKeys::default(), "documents", 7);
    let mut held_citations = HeldProjectionCitations::default();
    let env = StepHttpEnv {
        api_origin: "https://api.tearleads.test",
        bearer_token: Some("tok"),
        now_ms: 1_775_002_020_000,
        now_iso: "2026-04-01T00:07:00.000Z",
    };

    // 1) A stale lower-epoch projection from the in-memory cache (e.g.
    //    after an interrupted multi-page pull advanced the pin) stays in
    //    `CachedProjection` and must NOT record rollback.
    let mut cached_machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    cached_machine.doc_projection = Some(epoch1_proj.clone());
    cached_machine.budget.rewind_audit = RewindAuditState::CachedProjection;
    assert!(run_fresh_prepare(
        &mut cached_machine,
        &mut exec,
        &mut db,
        &mut held_citations,
        env,
    ));
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);

    // 2) A live projection fetched from the server (`PendingLiveAudit`)
    //    audits rollback ONCE even if retries re-enter PassEntry::Fresh.
    let mut server_machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    server_machine.doc_projection = Some(epoch1_proj);
    server_machine.budget.rewind_audit.note_live_projection();
    for _ in 0..2 {
        assert!(run_fresh_prepare(
            &mut server_machine,
            &mut exec,
            &mut db,
            &mut held_citations,
            env,
        ));
    }
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
    assert_eq!(incidents[0].occurrence_count, 1);
}
