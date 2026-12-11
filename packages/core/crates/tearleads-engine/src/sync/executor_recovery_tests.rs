//! Offline unit tests for peer-refusal CAS rebase (`documents.peer_salt`),
//! device-chain revocation eviction, and historical `authorizationTargets`
//! verification in [`super::executor_authz`].

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use serde_json::json;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::crypto_dek_wrap::compute_document_content_key_target_hash;
use super::document_sync_types::{DocumentSyncUpdateWire, WriterKeyIdentity};
use super::executor::DefaultSyncLaneExecutor;
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_doc_pull::{commit_peer_rebase_cas, resolve_document_peer_id};
use super::hex_lower;
use super::mutations::author::ContainerMutationAuthor;
use super::mutations::wraps::CallerUnwrapKeys;

fn make_author(seed_byte: u8) -> ContainerMutationAuthor {
    let (pk, sk) = ml_dsa87_keygen(&[seed_byte; 32]).unwrap();
    ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-1".to_owned(),
        signer_device_id: "dev-1".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    }
}

#[test]
fn register_trusted_user_chain_evicts_previously_active_revoked_device() {
    let mut exec =
        DefaultSyncLaneExecutor::new(make_author(1), CallerUnwrapKeys::default(), "note", 42);
    let (root_pk, _) = ml_dsa87_keygen(&[2; 32]).unwrap();
    let (dev_pk, _) = ml_dsa87_keygen(&[3; 32]).unwrap();
    let root_fp = hex_lower(&sha256_bytes(&root_pk));
    let dev_fp = hex_lower(&sha256_bytes(&dev_pk));
    let dev_uuid = "11111111-2222-3333-4444-555555555555";
    let h1 = "1".repeat(64);
    let h2 = "2".repeat(64);

    let chain_v1 = UserDeviceChain {
        user_id: "u-peer".to_owned(),
        root_signing_key_fingerprint: root_fp.clone(),
        root_recovery_key_fingerprint: "a".repeat(64),
        head_version: 1.0,
        head_key_epoch: 1.0,
        head_user_encryption_key_fingerprint: "b".repeat(64),
        head_state_hash: Some(h1.clone()),
        devices: vec![ChainDevice {
            device_id: dev_uuid.to_owned(),
            signing_key_fingerprint: dev_fp.clone(),
            encapsulation_key_fingerprint: "c".repeat(64),
            added_at: "2026-04-07T00:00:00.000Z".to_owned(),
            active: true,
            signing_public_key: HeldSigningKey::Bytes(dev_pk.clone()),
        }],
        key_epoch_fingerprints: vec!["b".repeat(64)],
    };
    exec.register_trusted_user_chain(&root_pk, chain_v1)
        .unwrap();
    let name_v1 = device_signer_name(dev_uuid, &h1).unwrap();
    assert!(
        exec.signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u-peer", &name_v1, &dev_fp))
    );

    let chain_v2_revoked = UserDeviceChain {
        user_id: "u-peer".to_owned(),
        root_signing_key_fingerprint: root_fp,
        root_recovery_key_fingerprint: "a".repeat(64),
        head_version: 2.0,
        head_key_epoch: 2.0,
        head_user_encryption_key_fingerprint: "d".repeat(64),
        head_state_hash: Some(h2.clone()),
        devices: vec![ChainDevice {
            device_id: dev_uuid.to_owned(),
            signing_key_fingerprint: dev_fp.clone(),
            encapsulation_key_fingerprint: "c".repeat(64),
            added_at: "2026-04-07T00:00:00.000Z".to_owned(),
            active: false,
            signing_public_key: HeldSigningKey::Bytes(dev_pk),
        }],
        key_epoch_fingerprints: vec!["b".repeat(64), "d".repeat(64)],
    };
    exec.register_trusted_user_chain(&root_pk, chain_v2_revoked)
        .unwrap();
    let name_v2 = device_signer_name(dev_uuid, &h2).unwrap();
    assert!(
        exec.signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u-peer", &name_v1, &dev_fp)),
        "historical v1 signer name must stay verifiable after later revocation"
    );
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u-peer", &name_v2, &dev_fp)),
        "revoked device must be refused under the post-removal v2 head"
    );
    assert!(
        !exec
            .signer_public_keys()
            .contains_key(&WriterKeyIdentity::new("u-peer", dev_uuid, &dev_fp)),
        "revoked device bare id must be evicted once inactive"
    );
}

#[test]
fn peer_rebase_cas_persists_peer_salt_and_aborts_cleanly_on_cas_conflict() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    let mut doc = DocumentRecord {
        app_kind: "note".to_owned(),
        local_id: "loc-1".to_owned(),
        document_id: Some("doc-1".to_owned()),
        access_epoch: 1,
        access_state_hash: Some("a".repeat(64)),
        effective_access_level: "write".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    };
    let _ = upsert_document(&mut storage, &doc).unwrap();
    assert!(
        save_history_checkpoint_cas(
            &mut storage,
            &DocumentHistoryCheckpoint {
                app_kind: "note".to_owned(),
                local_id: "loc-1".to_owned(),
                snapshot: "AQ==".to_owned(),
                end_version_vector: String::new(),
                revision: "rev-current".to_owned(),
                updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
            },
            None,
        )
        .unwrap()
    );
    assert_eq!(
        resolve_document_peer_id(&mut storage, "note", "loc-1", 42, "user-1").unwrap(),
        42
    );

    let conflicted = commit_peer_rebase_cas(
        &mut storage,
        &mut doc,
        "note",
        "loc-1",
        Some("rev-stale"),
        "rev-next",
        b"snap",
        "vv1",
        "out-1",
        b"upd",
        "cv1",
        "salt-1",
        "2026-04-07T00:00:01.000Z",
    )
    .unwrap();
    assert!(!conflicted, "stale CAS revision must return Ok(false)");
    assert!(
        get_document(&mut storage, "note", "loc-1")
            .unwrap()
            .unwrap()
            .peer_salt
            .is_none()
    );
    assert_eq!(
        resolve_document_peer_id(&mut storage, "note", "loc-1", 42, "user-1").unwrap(),
        42
    );

    let committed = commit_peer_rebase_cas(
        &mut storage,
        &mut doc,
        "note",
        "loc-1",
        Some("rev-current"),
        "rev-next",
        b"snap",
        "vv1",
        "out-1",
        b"upd",
        "cv1",
        "salt-1",
        "2026-04-07T00:00:02.000Z",
    )
    .unwrap();
    assert!(committed);
    let stored = get_document(&mut storage, "note", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(stored.peer_salt.as_deref(), Some("salt-1"));
    let exec_after_restart =
        DefaultSyncLaneExecutor::new(make_author(1), CallerUnwrapKeys::default(), "note", 42);
    let rotated_peer = exec_after_restart
        .peer_id_for_document(&mut storage, "note", "loc-1")
        .unwrap();
    assert_ne!(rotated_peer, 42);
}

#[test]
fn historical_authorization_builder_verifies_and_rejects_tampered_target_hash() {
    let ctr_mh = "3".repeat(64);
    let hist_doc_mh = "2".repeat(64);
    let cur_doc_mh = "1".repeat(64);
    let target_obj = json!({
        "containerId": "ctr-1",
        "containerManifestHash": ctr_mh,
        "containerKeyEpochId": "ep-1",
        "containerKeyEpoch": 1,
    });
    let expected_target_hash =
        compute_document_content_key_target_hash(&json!([target_obj])).unwrap();

    let ctr_bundle = json!({
        "manifestHash": ctr_mh,
        "state": {
            "containerId": "ctr-1",
            "organizationId": "org-1",
            "parentContainerId": null,
            "parentManifestHash": null,
            "referencedPrincipalHeads": [],
        },
    });
    let doc_proj = json!({
        "documentId": "doc-1",
        "documentManifest": {
            "manifestHash": cur_doc_mh,
            "state": { "organizationId": "org-1", "linkedContainerIds": ["ctr-1"] },
        },
        "documentManifestHistory": [{
            "manifestHash": hist_doc_mh,
            "state": { "organizationId": "org-1", "linkedContainerIds": ["ctr-1"] },
        }],
        "documentKekTargets": {
            "documentId": "doc-1",
            "linkSetManifestHash": cur_doc_mh,
            "documentKeyTargetHash": expected_target_hash,
            "linkedContainerManifestHashes": [ctr_mh],
            "linkedContainerKeyEpochIds": ["ep-1"],
            "targets": [target_obj],
        },
        "contentKeyBundle": { "contentKeyEpoch": 2 },
        "authorizingContainerPaths": [{
            "path": [ctr_bundle],
            "containerKeks": [],
        }],
    });
    let make_update = |target_hash: &str| DocumentSyncUpdateWire {
        id: "u-hist".to_owned(),
        document_id: "doc-1".to_owned(),
        access_epoch: 1,
        author_fingerprint: "a".repeat(64),
        created_at: "2026-04-07T00:00:00.000Z".to_owned(),
        dependency_version_vector: String::new(),
        partial_start_version_vector: String::new(),
        partial_end_version_vector: String::new(),
        plaintext_hash: "b".repeat(64),
        encrypted_data: "{}".to_owned(),
        write_header: json!({
            "version": 1,
            "accessManifestHash": hist_doc_mh,
            "targetHash": target_hash,
            "dependencyManifestHashes": [ctr_mh],
        }),
        authorization_targets: Some(vec![target_obj.clone()]),
    };

    let valid = build_document_write_authorizations_for_updates(
        &doc_proj,
        &[],
        &[make_update(&expected_target_hash)],
        &BTreeMap::new(),
    )
    .unwrap();
    let hist_key = (hist_doc_mh.clone(), expected_target_hash);
    assert!(valid.contains_key(&hist_key));
    assert!(valid[&hist_key].historical);

    let tampered = build_document_write_authorizations_for_updates(
        &doc_proj,
        &[],
        &[make_update(&"f".repeat(64))],
        &BTreeMap::new(),
    )
    .unwrap_err();
    assert!(
        tampered
            .to_string()
            .contains("authorizationTargets hash disagrees with writeHeader targetHash"),
        "unexpected error: {tampered}"
    );
}
