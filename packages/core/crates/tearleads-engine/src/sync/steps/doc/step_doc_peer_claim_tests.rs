//! Regression tests proving `finish_adopted_seed_reconcile` and
//! `replace_damaged_name` resolve org-scoped `PeerClaim` signers (from
//! `exec.signers_for_org(Some(org_id))` and `held`) instead of dropping them
//! via `effective_signers_for_org(deps.exec, None)`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use loro::LoroDoc;
use serde_json::json;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, list_document_verified_attribution,
};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
    save_history_checkpoint_cas,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::document::peer_claim::derive_peer_claim_peer_id;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::{
    create_document_with_peer_id, empty_version_vector, encode_base64, encode_version_vector,
    export_all_updates,
};
use crate::editing::{CONTAINER_METADATA_APP_KIND, CreditedHistoryUpdate, DOCUMENTS_APP_KIND};
use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::documents::peer_claim::{PeerClaimSigner, ensure_peer_claim_in_doc};
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps};
use crate::sync::{SyncError, hex_lower};
use crate::test_support::TestRng;

const NOW_ISO: &str = "2026-12-16T00:00:00.000Z";
const ORG_ID: &str = "org-scoped-1";

fn make_exec(app_kind: &str) -> DefaultSyncLaneExecutor {
    let (pk, sk) = ml_dsa87_keygen(&[0x42; 32]).unwrap();
    let author = ContainerMutationAuthor {
        organization_id: ORG_ID.to_owned(),
        signer_user_id: "u-self".to_owned(),
        signer_device_id: "dev-self".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    };
    let caller_keys = CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: StringMap::new(),
        group_secret_keys_by_epoch_id: StringMap::new(),
    };
    DefaultSyncLaneExecutor::new(author, caller_keys, app_kind, 7)
}

fn make_org_scoped_peer_claim_signer(
    exec: &mut DefaultSyncLaneExecutor,
    user_id: &str,
    seed_byte: u8,
) -> PeerClaimSigner {
    let (pk, sk) = ml_dsa87_keygen(&[seed_byte; 32]).unwrap();
    let fp = hex_lower(&sha256_bytes(&pk));
    let device_id =
        device_signer_name("11111111-1111-4111-8111-111111111111", &"a".repeat(64)).unwrap();
    exec.register_org_trusted_signer_key(
        ORG_ID,
        WriterKeyIdentity::new(user_id, &device_id, &fp),
        pk.clone(),
    )
    .unwrap();
    PeerClaimSigner {
        user_id: user_id.to_owned(),
        device_id,
        public_key: pk,
        secret_key: Zeroizing::new(sk),
        key_fingerprint: fp,
    }
}

fn make_doc_row(app_kind: &str, local_id: &str, doc_id: &str, vv: String) -> DocumentRecord {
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
        snapshot_end_version: vv,
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: NOW_ISO.to_owned(),
    }
}

fn signed_remote_doc_with_claim(
    doc_id: &str,
    signer: &PeerClaimSigner,
    mutate: impl FnOnce(&LoroDoc),
) -> (LoroDoc, u64, CreditedHistoryUpdate) {
    let salt = "org-claim-salt";
    let peer = derive_peer_claim_peer_id(&signer.public_key, doc_id, salt).unwrap();
    let doc = create_document_with_peer_id(peer).unwrap();
    let mut rng = TestRng(55);
    assert!(ensure_peer_claim_in_doc(&doc, &mut rng, peer, doc_id, salt, signer, NOW_ISO).unwrap());
    mutate(&doc);
    doc.commit();
    let end_vv = encode_version_vector(&doc);
    let credited = CreditedHistoryUpdate {
        update_id: "upd-org-1".to_owned(),
        partial_start_version_vector: empty_version_vector(),
        partial_end_version_vector: end_vv,
        writer_user_id: signer.user_id.clone(),
        writer_device_id: signer.device_id.clone(),
        writer_key_fingerprint: signer.key_fingerprint.clone(),
        signed_at: NOW_ISO.to_owned(),
        created_at: NOW_ISO.to_owned(),
    };
    (doc, peer, credited)
}

fn with_step_deps<T>(
    exec: &mut DefaultSyncLaneExecutor,
    db: &mut NativeSqliteConnection,
    seed: u8,
    f: impl FnOnce(
        &mut StepRuntimeDeps<
            '_,
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        >,
    ) -> T,
) -> T {
    let mut held = HeldProjectionCitations::default();
    let mut rng = TestRng(seed);
    let mut deps =
        StepRuntimeDeps::<ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>> {
            exec,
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
fn adopted_seed_reconcile_resolves_org_scoped_peer_claim_author() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    let mut exec = make_exec(DOCUMENTS_APP_KIND);
    let org_signer = make_org_scoped_peer_claim_signer(&mut exec, "u-org-seed", 0x51);

    // Local adopted seed checkpoint with matching seedTag and different peer.
    let local_doc = create_document_with_peer_id(901).unwrap();
    crate::crdt::document_shape::write_seed_tag(&local_doc, "seed-tag-org").unwrap();
    local_doc.get_text("text").insert(0, "Local seed").unwrap();
    local_doc.commit();
    let local_snap = export_all_updates(&local_doc).unwrap();
    let local_vv = encode_version_vector(&local_doc);
    let _ = upsert_document(
        &mut db,
        &make_doc_row(
            DOCUMENTS_APP_KIND,
            "loc-seed-org",
            "doc-seed-org",
            local_vv.clone(),
        ),
    )
    .unwrap();
    assert!(
        save_history_checkpoint_cas(
            &mut db,
            &DocumentHistoryCheckpoint {
                app_kind: DOCUMENTS_APP_KIND.to_owned(),
                local_id: "loc-seed-org".to_owned(),
                snapshot: encode_base64(&local_snap),
                end_version_vector: local_vv,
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
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: "loc-seed-org".to_owned(),
            update_data: encode_base64(&local_snap),
            created_at: NOW_ISO.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: "upd-1".to_owned(),
                partial: None,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    let (remote_doc, peer, credited) =
        signed_remote_doc_with_claim("doc-seed-org", &org_signer, |doc| {
            crate::crdt::document_shape::write_seed_tag(doc, "seed-tag-org").unwrap();
            doc.get_text("text").insert(0, "Remote seed").unwrap();
        });
    let proj = json!({
        "documentId": "doc-seed-org",
        "organizationId": ORG_ID,
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": "mh-1",
            "state": { "documentId": "doc-seed-org", "organizationId": ORG_ID, "epoch": 1 },
        },
    });
    let mut machine =
        DocumentSyncStepMachine::new(DOCUMENTS_APP_KIND, "loc-seed-org", "doc-seed-org");
    machine.doc_projection = Some(proj.clone());
    let mut sub = DrainPullPagesStep::verify_raw(
        DOCUMENTS_APP_KIND.to_owned(),
        "loc-seed-org".to_owned(),
        "doc-seed-org".to_owned(),
        proj,
    );
    let verify = sub.verify.as_mut().unwrap();
    verify.signed = remote_doc;
    verify.credited = vec![credited];

    let _ = with_step_deps(&mut exec, &mut db, 11, |deps| {
        machine.finish_adopted_seed_reconcile(deps, &mut sub, "seed-tag-org")
    })
    .unwrap();

    let spans =
        list_document_verified_attribution(&mut db, DOCUMENTS_APP_KIND, "loc-seed-org").unwrap();
    let span = spans
        .iter()
        .find(|s| s.peer_id == peer.to_string())
        .expect("reconciled seed span must be stored");
    assert_eq!(
        span.authority_kind,
        AttributionAuthorityKind::Authored,
        "org-scoped PeerClaim signer must resolve as Authored during adopted-seed reconcile"
    );
    assert_eq!(span.author_user_id, "u-org-seed");
}

#[test]
fn replace_damaged_name_resolves_org_scoped_peer_claim_author() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    let mut exec = make_exec(CONTAINER_METADATA_APP_KIND);
    let org_signer = make_org_scoped_peer_claim_signer(&mut exec, "u-org-folder", 0x52);

    let folder_id = "folder-dmg-1";
    let meta_doc_id = "meta-doc-dmg-1";
    upsert_container(
        &mut db,
        &ContainerRecord {
            id: folder_id.to_owned(),
            organization_id: ORG_ID.to_owned(),
            parent_id: Some("root-1".to_owned()),
            system_slot: None,
            metadata_document_id: Some(meta_doc_id.to_owned()),
            display_name: Some("Old Name".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: false,
            server_created_at: Some(NOW_ISO.to_owned()),
            server_updated_at: Some(NOW_ISO.to_owned()),
            local_created_at: NOW_ISO.to_owned(),
            local_updated_at: NOW_ISO.to_owned(),
        },
    )
    .unwrap();
    let _ = upsert_document(
        &mut db,
        &make_doc_row(
            CONTAINER_METADATA_APP_KIND,
            folder_id,
            meta_doc_id,
            empty_version_vector(),
        ),
    )
    .unwrap();

    let (remote_doc, peer, credited) =
        signed_remote_doc_with_claim(meta_doc_id, &org_signer, |doc| {
            doc.get_map("container")
                .insert("name", "Repaired Folder")
                .unwrap();
        });
    let proj = json!({
        "documentId": meta_doc_id,
        "organizationId": ORG_ID,
        "contentKeyBundle": { "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": "mh-meta",
            "state": { "documentId": meta_doc_id, "organizationId": ORG_ID, "epoch": 1 },
        },
        "authorizingContainerPaths": [{
            "path": [{
                "state": {
                    "containerId": folder_id,
                    "metadataDocumentId": meta_doc_id,
                },
            }],
        }],
    });
    let mut machine =
        DocumentSyncStepMachine::new(CONTAINER_METADATA_APP_KIND, folder_id, meta_doc_id);
    machine.doc_projection = Some(proj.clone());
    let mut sub = DrainPullPagesStep::verify_raw(
        CONTAINER_METADATA_APP_KIND.to_owned(),
        folder_id.to_owned(),
        meta_doc_id.to_owned(),
        proj,
    );
    let verify = sub.verify.as_mut().unwrap();
    verify.signed = remote_doc;
    verify.credited = vec![credited];

    let _ = with_step_deps(&mut exec, &mut db, 12, |deps| {
        machine.replace_damaged_name(deps, &mut sub, SyncError::protocol("damaged"))
    })
    .unwrap();

    let spans = list_document_verified_attribution(&mut db, CONTAINER_METADATA_APP_KIND, folder_id)
        .unwrap();
    let span = spans
        .iter()
        .find(|s| s.peer_id == peer.to_string())
        .expect("replaced damaged-name span must be stored");
    assert_eq!(
        span.authority_kind,
        AttributionAuthorityKind::Authored,
        "org-scoped PeerClaim signer must resolve as Authored during replace_damaged_name"
    );
    assert_eq!(span.author_user_id, "u-org-folder");
}
