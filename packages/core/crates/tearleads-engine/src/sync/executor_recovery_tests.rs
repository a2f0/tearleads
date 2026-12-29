//! Offline unit tests for peer-refusal CAS rebase (`documents.peer_salt`),
//! device-chain revocation eviction, and historical `authorizationTargets`
//! verification in [`super::executor_authz`].

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
    append_history_updates, list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey, UserDeviceChain};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::crdt::document_shape::{
    initialize_document_kind, read_document_text, set_document_text,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
    import_updates,
};
use crate::test_support::TestRng;

use super::crypto_dek_wrap::compute_document_content_key_target_hash;
use super::document_pull::document_authorization_key;
use super::document_sync_types::{DocumentPeerFrontier, DocumentSyncUpdateWire, WriterKeyIdentity};
use super::executor::DefaultSyncLaneExecutor;
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_doc_pull::{
    PeerRecoveryCommit, apply_peer_refusal_recovery, commit_peer_recovery_cas,
    resolve_document_peer_id,
};
use super::hex_lower;
use super::mutations::author::ContainerMutationAuthor;
use super::mutations::wraps::CallerUnwrapKeys;
use super::peer_rebase::PeerRefusalKind;
use super::tail_settlement::reconstruct_document_from_storage;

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

fn make_doc_record(
    local_id: &str,
    document_id: &str,
    committed_vv: Option<&str>,
) -> DocumentRecord {
    DocumentRecord {
        app_kind: "note".to_owned(),
        local_id: local_id.to_owned(),
        document_id: Some(document_id.to_owned()),
        access_epoch: 1,
        access_state_hash: Some("a".repeat(64)),
        effective_access_level: "write".to_owned(),
        last_commit_lsn: None,
        pending_base_version: committed_vv.map(str::to_owned),
        pull_continuation: None,
        peer_salt: None,
        committed_version: committed_vv.map(str::to_owned),
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    }
}

#[test]
fn peer_rebase_cas_persists_peer_salt_and_aborts_cleanly_on_cas_conflict() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    let mut doc = make_doc_record("loc-1", "doc-1", None);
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

    let conflicted = commit_peer_recovery_cas(
        &mut storage,
        &mut doc,
        &PeerRecoveryCommit {
            app_kind: "note",
            local_id: "loc-1",
            expected_prev_rev: Some("rev-stale"),
            new_rev: "rev-next",
            snap: b"snap",
            end_vv: "vv1",
            outbox_uid: "out-1",
            update_bytes: b"upd",
            committed_version: "cv1",
            new_salt: Some("salt-1"),
            consumed_row_ids: &[],
            now_iso: "2026-04-07T00:00:01.000Z",
            replacement_attribution: None,
        },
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

    let committed = commit_peer_recovery_cas(
        &mut storage,
        &mut doc,
        &PeerRecoveryCommit {
            app_kind: "note",
            local_id: "loc-1",
            expected_prev_rev: Some("rev-current"),
            new_rev: "rev-next",
            snap: b"snap",
            end_vv: "vv1",
            outbox_uid: "out-1",
            update_bytes: b"upd",
            committed_version: "cv1",
            new_salt: Some("salt-1"),
            consumed_row_ids: &[],
            now_iso: "2026-04-07T00:00:02.000Z",
            replacement_attribution: None,
        },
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
fn peer_relay_recovery_preserves_queued_local_edits_on_reconstruction() {
    for is_recovery in [false, true] {
        let mut storage = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();

        let remote_doc = create_document_with_peer_id(10).unwrap();
        initialize_document_kind(&remote_doc, "note").unwrap();
        set_document_text(&remote_doc, "Base committed").unwrap();
        let remote_bytes = export_updates_since(&remote_doc, None).unwrap();
        let committed_vv = encode_version_vector(&remote_doc);

        let local_doc = create_document_with_peer_id(42).unwrap();
        import_updates(&local_doc, &[&remote_bytes]).unwrap();
        let before_local_vv = encode_version_vector(&local_doc);
        set_document_text(&local_doc, "Base committed + unsent local edit").unwrap();
        let local_delta = export_updates_since(&local_doc, Some(&before_local_vv)).unwrap();

        let _ = upsert_document(
            &mut storage,
            &make_doc_record("loc-relay", "doc-relay", Some(&committed_vv)),
        )
        .unwrap();
        let mut rows = vec![
            DocumentHistoryUpdate {
                id: "remote:base".to_owned(),
                app_kind: "note".to_owned(),
                local_id: "loc-relay".to_owned(),
                update_data: encode_base64(&remote_bytes),
                created_at: "2026-04-07T00:00:00.000Z".to_owned(),
                state: HistoryUpdateState::SettledTail {
                    origin: SettledTailOrigin::Remote,
                    rekey_count: 0,
                },
            },
            DocumentHistoryUpdate {
                id: "local:unsent-1".to_owned(),
                app_kind: "note".to_owned(),
                local_id: "loc-relay".to_owned(),
                update_data: encode_base64(&local_delta),
                created_at: "2026-04-07T00:00:01.000Z".to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                    rekey_count: 0,
                    partial: None,
                },
            },
        ];
        if is_recovery {
            rows.push(DocumentHistoryUpdate {
                id: "recovery:seed-1".to_owned(),
                app_kind: "note".to_owned(),
                local_id: "loc-relay".to_owned(),
                update_data: encode_base64(&local_delta),
                created_at: "2026-04-07T00:00:01.500Z".to_owned(),
                state: HistoryUpdateState::Outbox {
                    update_id: "22222222-2222-4222-8222-222222222222".to_owned(),
                    rekey_count: 0,
                    partial: None,
                },
            });
        }
        append_history_updates(&mut storage, &rows).unwrap();

        let mut rng = TestRng(77);
        let recovered = apply_peer_refusal_recovery(
            &mut storage,
            &mut rng,
            None,
            42,
            "user-1",
            "note",
            "loc-relay",
            PeerRefusalKind::DependencyUncommitted,
            &[DocumentPeerFrontier {
                peer_id: "10".to_owned(),
                committed_end_counter: 0,
            }],
            "2026-04-07T00:00:02.000Z",
        )
        .unwrap();
        assert!(
            recovered,
            "regressed dependency frontier must trigger Relay"
        );

        let queued = list_queued_history_updates(&mut storage, "note", "loc-relay").unwrap();
        assert_eq!(queued.len(), 1);
        assert!(matches!(queued[0].state, HistoryUpdateState::Outbox { .. }));
        assert_eq!(queued[0].id.starts_with("recovery:"), is_recovery);
        let recon =
            reconstruct_document_from_storage(&mut storage, "note", "loc-relay", 42).unwrap();
        assert_eq!(
            read_document_text(&recon.doc),
            "Base committed + unsent local edit"
        );
        assert!(
            get_document(&mut storage, "note", "loc-relay")
                .unwrap()
                .unwrap()
                .peer_salt
                .is_none()
        );
    }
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
        &StringMap::new(),
    )
    .unwrap();
    let hist_key = document_authorization_key(&hist_doc_mh, &expected_target_hash);
    assert!(valid.contains_key(&hist_key));
    assert!(valid.get(&hist_key).unwrap().historical);

    let tampered = build_document_write_authorizations_for_updates(
        &doc_proj,
        &[],
        &[make_update(&"f".repeat(64))],
        &StringMap::new(),
    )
    .unwrap_err();
    assert!(
        tampered
            .to_string()
            .contains("authorizationTargets hash disagrees with writeHeader targetHash"),
        "unexpected error: {tampered}"
    );
}

#[test]
fn parse_document_sync_response_handles_authorization_targets_field() {
    let base_update = json!({
        "id": "u-1",
        "documentId": "doc-1",
        "accessEpoch": 1,
        "authorFingerprint": "a".repeat(64),
        "createdAt": "2026-04-07T00:00:00.000Z",
        "dependencyVersionVector": "",
        "partialStartVersionVector": "",
        "partialEndVersionVector": "",
        "plaintextHash": "b".repeat(64),
        "encryptedData": "{}",
        "writeHeader": { "version": 1 },
        "authorizationTargets": [{
            "containerId": "ctr-1",
            "containerManifestHash": "c".repeat(64),
            "containerKeyEpochId": "ep-1",
            "containerKeyEpoch": 1
        }]
    });
    let resp = json!({
        "documentId": "doc-1",
        "acceptedOutgoingUpdateIds": [],
        "commitLsn": "0/0",
        "commitLsnMode": "untracked",
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false,
            "nextCursor": null,
            "throughUpdateCount": 1,
            "throughUpdateId": "u-1"
        },
        "updates": [base_update]
    });
    let parsed =
        super::document_sync_wire::parse_document_sync_response(&resp, "doc-1", 1).unwrap();
    assert_eq!(parsed.updates.len(), 1);
    let targets = parsed.updates[0].authorization_targets.as_ref().unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0]["containerId"], "ctr-1");

    let mut bad = resp;
    bad["updates"][0]["authorizationTargets"] = json!("invalid");
    assert!(super::document_sync_wire::parse_document_sync_response(&bad, "doc-1", 1).is_err());
}
