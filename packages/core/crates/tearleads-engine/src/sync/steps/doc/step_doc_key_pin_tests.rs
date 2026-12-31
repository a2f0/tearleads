use serde_json::{Value, json};
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::step_doc::DocumentSyncStepMachine;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::sync::steps::doc::step_doc_parse::ContentKeyBundleWire;
use crate::sync::steps::doc::step_doc_push::RewindAuditState;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db, seed_document_stub};

use super::*;

pub(super) fn seed_doc_row<S: StoragePort>(db: &mut S, local_id: &str, bundle: Option<&Value>) {
    seed_document_stub(db, "documents", local_id, "doc-1");
    if let Some(bundle) = bundle {
        let _ = db
            .exec(&SqlQuery {
                sql: r#"UPDATE "documents" SET content_key_bundle = ?1 WHERE app_kind = 'documents' AND local_id = ?2"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(serde_json::to_string(bundle).unwrap()),
                    SqlValue::Text(local_id.to_owned()),
                ],
            })
            .unwrap();
    }
}

pub(super) fn bundle_json(epoch: u32, ch: &str) -> Value {
    json!({
        "contentKeyEpoch": epoch,
        "contentKeyCommitment": ch.repeat(64),
    })
}

pub(super) fn doc_projection_with_bundle(bundle: &Value) -> Value {
    json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": "m-1",
            "state": {
                "organizationId": "org-1",
                "linkedContainerIds": ["c-1"],
            }
        },
        "documentKekTargets": {
            "linkSetManifestHash": "m-1",
            "documentKeyTargetHash": "t-1",
        },
        "contentKeyBundle": bundle,
    })
}

pub(super) fn test_env() -> StepHttpEnv<'static> {
    StepHttpEnv {
        api_origin: "https://api.tearleads.test",
        bearer_token: Some("tok-1"),
        now_ms: 1_775_044_800_000,
        now_iso: "2026-04-01T00:05:00.000Z",
    }
}

pub(in crate::sync) fn make_test_exec() -> DefaultSyncLaneExecutor {
    let (pk, sk) = ml_dsa87_keygen(&[0x55; 32]).unwrap();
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
    DefaultSyncLaneExecutor::new(author, caller_keys, "documents", 1)
}

pub(in crate::sync) fn with_step_deps<S: StoragePort, R>(
    exec: &mut DefaultSyncLaneExecutor,
    db: &mut S,
    f: impl FnOnce(&mut StepRuntimeDeps<'_, ConcreteStepPorts<S, PureRustBulkCrypto, TestRng>>) -> R,
) -> R {
    let mut held_citations = HeldProjectionCitations::default();
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(9);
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

#[test]
fn writer_signed_replacement_at_same_epoch_refreshes_pin_without_incident() {
    let dir = TempTestDir::new("key-pin-replace");
    let mut db = open_chacha_db(&dir, "pin.db", 0x31);
    let ep2_a = bundle_json(2, "a");
    let ep2_b = bundle_json(2, "b");
    seed_doc_row(&mut db, "loc-1", Some(&ep2_a));

    // Same epoch and commitment is a no-op.
    assert!(
        !persist_content_key_bundle_if_current_or_newer(
            &mut db,
            "documents",
            "loc-1",
            ContentKeyBundleWire::from_wire(&ep2_a),
        )
        .unwrap()
    );
    // Writer-signed replacement at the same epoch updates the stored bundle
    // with zero security incidents (`#4140`).
    assert!(
        persist_content_key_bundle_if_current_or_newer(
            &mut db,
            "documents",
            "loc-1",
            ContentKeyBundleWire::from_wire(&ep2_b),
        )
        .unwrap()
    );
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(ep2_b)
    );
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);
}

#[test]
fn epoch_rewind_keeps_pin_until_writer_heal_replaces_even_multi_rotation_pin() {
    let dir = TempTestDir::new("key-pin-rewind");
    let mut db = open_chacha_db(&dir, "pin.db", 0x32);
    let ep3 = bundle_json(3, "a");
    let ep1 = bundle_json(1, "1");
    let ep2_healed = bundle_json(2, "b");
    seed_doc_row(&mut db, "loc-1", Some(&ep3));

    // Rewound epoch-1 bundle must NOT overwrite the higher local epoch-3 pin.
    assert!(
        !persist_content_key_bundle_if_current_or_newer(
            &mut db,
            "documents",
            "loc-1",
            ContentKeyBundleWire::from_wire(&ep1),
        )
        .unwrap()
    );
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(ep3)
    );

    let ep1_proj = doc_projection_with_bundle(&ep1);
    assert_eq!(
        audit_pinned_content_key_rewind(
            &mut db,
            &RewindAuditTarget {
                api_origin: "https://api.tearleads.test",
                app_kind: "documents",
                local_id: "loc-1",
                document_id: "doc-1",
                doc_head: VerifiedDocumentHeadRef::from_verified(&ep1_proj),
                now_iso: "2026-04-01T00:06:00.000Z",
            },
            None,
        )
        .unwrap(),
        Some((3, 1))
    );
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);

    // Writer heal `1 -> 2` replaces the stale epoch-3 pin cleanly.
    persist_healed_content_key_bundle(
        &mut db,
        "documents",
        "loc-1",
        ContentKeyBundleWire::from_wire(&ep2_healed),
    )
    .unwrap();
    assert_eq!(
        load_pinned_content_key_bundle(&mut db, "documents", "loc-1").unwrap(),
        Some(ep2_healed)
    );
}

#[test]
fn cached_lower_epoch_projection_skips_false_rollback_and_live_rewind_audits_once() {
    let dir = TempTestDir::new("key-pin-cached");
    let mut db = open_chacha_db(&dir, "pin.db", 0x33);
    let epoch2_pin = bundle_json(2, "a");
    let epoch1_proj = doc_projection_with_bundle(&bundle_json(1, "1"));
    seed_doc_row(&mut db, "loc-1", Some(&epoch2_pin));
    let mut exec = make_test_exec();

    // Cached lagging projection is dropped in favor of a live fetch.
    exec.insert_verified_doc_projection("doc-1".to_owned(), epoch1_proj.clone());
    let mut cached_machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    let dropped = with_step_deps(&mut exec, &mut db, |deps| {
        cached_machine
            .should_drop_held_projection(
                deps,
                true,
                false,
                VerifiedDocumentHeadRef::from_verified(&epoch1_proj),
            )
            .unwrap()
    });
    assert!(dropped);
    assert!(exec.verified_doc_projections.get("doc-1").is_none());

    // Cached projection never records a false rollback incident.
    cached_machine.doc_projection = Some(epoch1_proj.clone());
    cached_machine.budget.rewind_audit = RewindAuditState::default();
    assert!(with_step_deps(&mut exec, &mut db, |deps| {
        cached_machine.prepare_fresh_pass_entry(deps).unwrap()
    }));
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 0);

    // Live projection audits `document.content_key_rewind` exactly once per pass.
    let mut server_machine = DocumentSyncStepMachine::new("documents", "loc-1", "doc-1");
    server_machine.doc_projection = Some(epoch1_proj);
    server_machine.budget.rewind_audit.note_live_projection();
    for _ in 0..2 {
        assert!(with_step_deps(&mut exec, &mut db, |deps| {
            server_machine.prepare_fresh_pass_entry(deps).unwrap()
        }));
    }
    let incidents = list_security_incidents(&mut db, 10).unwrap();
    assert_eq!(incidents.len(), 1);
    assert_eq!(incidents[0].code, "rollback");
    assert_eq!(incidents[0].operation, DOCUMENT_CONTENT_KEY_REWIND_OP);
    assert_eq!(incidents[0].occurrence_count, 1);
}

#[test]
fn pin_storage_write_errors_propagate_instead_of_silently_succeeding() {
    struct FailPinUpdate<S>(S);
    impl<S: StoragePort> StoragePort for FailPinUpdate<S> {
        fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
            if query
                .sql
                .contains("UPDATE \"documents\" SET content_key_bundle")
            {
                return Err(PortError::Io("simulated pin write error".to_owned()));
            }
            self.0.exec(query)
        }
    }

    let dir = TempTestDir::new("key-pin-io-err");
    let mut db = open_chacha_db(&dir, "pin.db", 0x35);
    let ep2 = bundle_json(2, "a");
    let ep3 = bundle_json(3, "b");
    seed_doc_row(&mut db, "loc-1", Some(&ep2));
    let mut failing = FailPinUpdate(db);

    assert!(matches!(
        persist_content_key_bundle_if_current_or_newer(
            &mut failing,
            "documents",
            "loc-1",
            ContentKeyBundleWire::from_wire(&ep3),
        ),
        Err(SyncError::Port(_))
    ));
    assert!(matches!(
        persist_healed_content_key_bundle(
            &mut failing,
            "documents",
            "loc-1",
            ContentKeyBundleWire::from_wire(&ep2),
        ),
        Err(SyncError::Port(_))
    ));
}
