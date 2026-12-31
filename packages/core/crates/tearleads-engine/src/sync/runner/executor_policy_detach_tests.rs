//! Offline unit tests for per-state principal-policy signer resolution &
//! monotonicity (`executor_principal_signers`), `contentKeyBundles` fallback in
//! historical document write authorizations (`executor_authz`), and durable
//! detach sighting persistence (`executor_attach_detach`).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_client::subsystems::documents::RemovedSlotSightingWrite;
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::progress::{
    AddedDevice, ChainAdvance, ChainDevice, HeldSigningKey, UserDeviceChain,
};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::sync::documents::document_pull::document_authorization_key;
use crate::sync::documents::document_sync_types::DocumentSyncUpdateWire;
use crate::sync::hex_lower;
use crate::sync::keys::crypto_dek_wrap::compute_document_content_key_target_hash;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_attach_detach::persist_detach_sighting_writes;
use crate::sync::runner::executor_authz::build_document_write_authorizations_for_updates;
use crate::sync::runner::executor_principal_signers::resolve_policy_signers_for_bundle;
use crate::sync::trust::device_chain::SyncedUserDeviceChain;

fn make_author(seed: u8) -> ContainerMutationAuthor {
    let (pub_k, sec_k) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-1".to_owned(),
        signer_device_id: "dev-1".to_owned(),
        signer_public_key: pub_k,
        signer_secret_key: Zeroizing::new(sec_k),
    }
}

struct PolicyChainFixture {
    exec: DefaultSyncLaneExecutor,
    d1_fp: String,
    d2_fp: String,
    d1_at_h1: String,
    d1_at_h3: String,
    d2_at_h1: String,
    d2_at_h2: String,
    d2_at_h3: String,
}

fn make_policy_chain_fixture() -> PolicyChainFixture {
    let (root_pub, _) = ml_dsa87_keygen(&[30; 32]).unwrap();
    let (first_pub, _) = ml_dsa87_keygen(&[31; 32]).unwrap();
    let (second_pub, _) = ml_dsa87_keygen(&[32; 32]).unwrap();
    let root_fp = hex_lower(&sha256_bytes(&root_pub));
    let d1_fp = hex_lower(&sha256_bytes(&first_pub));
    let d2_fp = hex_lower(&sha256_bytes(&second_pub));
    let d1_id = "11111111-1111-4111-8111-111111111111";
    let d2_id = "22222222-2222-4222-8222-222222222222";
    let (h1_b, h2_b, h3_b) = ([0x11_u8; 32], [0x22_u8; 32], [0x33_u8; 32]);
    let (h1, h2, h3) = (hex_lower(&h1_b), hex_lower(&h2_b), hex_lower(&h3_b));

    let synced = SyncedUserDeviceChain {
        chain: UserDeviceChain {
            user_id: "alice".to_owned(),
            root_signing_key_fingerprint: root_fp.clone(),
            root_recovery_key_fingerprint: "a".repeat(64),
            head_version: 3.0,
            head_key_epoch: 2.0,
            head_user_encryption_key_fingerprint: "b".repeat(64),
            head_state_hash: Some(h3.clone()),
            devices: vec![
                ChainDevice {
                    device_id: d1_id.to_owned(),
                    signing_key_fingerprint: d1_fp.clone(),
                    encapsulation_key_fingerprint: "c".repeat(64),
                    added_at: "2026-04-07T00:00:00.000Z".to_owned(),
                    active: false,
                    signing_public_key: HeldSigningKey::Bytes(first_pub.clone()),
                },
                ChainDevice {
                    device_id: d2_id.to_owned(),
                    signing_key_fingerprint: d2_fp.clone(),
                    encapsulation_key_fingerprint: "d".repeat(64),
                    added_at: "2026-04-07T00:01:00.000Z".to_owned(),
                    active: true,
                    signing_public_key: HeldSigningKey::Bytes(second_pub.clone()),
                },
            ],
            key_epoch_fingerprints: vec!["b".repeat(64)],
        },
        advance: ChainAdvance {
            head: None,
            state_hashes: vec![h1_b, h2_b, h3_b],
            removals: Vec::new(),
            added_devices: vec![
                AddedDevice {
                    device_id: d1_id.to_owned(),
                    signing_public_key: encode_canonical_base64(&first_pub),
                    signing_key_fingerprint: d1_fp.clone(),
                    encapsulation_public_key: String::new(),
                    encapsulation_key_fingerprint: "c".repeat(64),
                    added_at: "2026-04-07T00:00:00.000Z".to_owned(),
                    added_version: 1.0,
                    removed_version: Some(3.0),
                },
                AddedDevice {
                    device_id: d2_id.to_owned(),
                    signing_public_key: encode_canonical_base64(&second_pub),
                    signing_key_fingerprint: d2_fp.clone(),
                    encapsulation_public_key: String::new(),
                    encapsulation_key_fingerprint: "d".repeat(64),
                    added_at: "2026-04-07T00:01:00.000Z".to_owned(),
                    added_version: 2.0,
                    removed_version: None,
                },
            ],
            opened_key_epochs: Vec::new(),
        },
        checkpoint: UserDeviceChainCheckpoint {
            identity_trust_domain: "http://127.0.0.1".to_owned(),
            user_id: "alice".to_owned(),
            root_signing_key_fingerprint: root_fp,
            root_recovery_key_fingerprint: "a".repeat(64),
            version: 3,
            state_hash: h3.clone(),
            updated_at: "2026-04-07T00:02:00.000Z".to_owned(),
        },
    };
    let mut exec =
        DefaultSyncLaneExecutor::new(make_author(1), CallerUnwrapKeys::default(), "note", 99);
    exec.register_synced_user_chain(&root_pub, &synced).unwrap();
    PolicyChainFixture {
        exec,
        d1_fp,
        d2_fp,
        d1_at_h1: device_signer_name(d1_id, &h1).unwrap(),
        d1_at_h3: device_signer_name(d1_id, &h3).unwrap(),
        d2_at_h1: device_signer_name(d2_id, &h1).unwrap(),
        d2_at_h2: device_signer_name(d2_id, &h2).unwrap(),
        d2_at_h3: device_signer_name(d2_id, &h3).unwrap(),
    }
}

fn state_json(ver: u64, device: &str, fp: &str) -> serde_json::Value {
    json!({
        "version": ver,
        "signerUserId": "alice",
        "signerDeviceId": device,
        "signerUserKeyFingerprint": fp,
    })
}

#[test]
fn policy_signer_resolver_enforces_chain_activity_and_monotonicity() {
    let f = make_policy_chain_fixture();
    let signers = f.exec.signer_public_keys();
    let histories = f.exec.trusted_chain_histories();

    // Valid: v1 signed by d1@h1 before removal, v2 signed by active d2@h2.
    let valid_bundle = json!({
        "previousStates": [{ "state": state_json(1, &f.d1_at_h1, &f.d1_fp) }],
        "currentState": state_json(2, &f.d2_at_h2, &f.d2_fp),
    });
    let resolve = |b: &serde_json::Value| {
        resolve_policy_signers_for_bundle(
            crate::sync::trust::parse::principal_policy_parse::PolicyBundleWire::from_wire(b),
            signers,
            histories,
        )
    };
    let resolved = resolve(&valid_bundle).unwrap();
    assert_eq!(resolved.len(), 2);

    // Refused: removed d1 signing under post-removal head h3.
    let removed_at_h3 = json!({
        "previousStates": [],
        "currentState": state_json(1, &f.d1_at_h3, &f.d1_fp),
    });
    assert!(
        resolve(&removed_at_h3)
            .unwrap_err()
            .to_string()
            .contains("not active at cited chain state")
    );

    // Refused: monotonicity — v1 already proved chain v3 (where d1 was removed),
    // so v2 cannot be signed by removed d1 citing pre-removal h1.
    let backdated = json!({
        "previousStates": [{ "state": state_json(1, &f.d2_at_h3, &f.d2_fp) }],
        "currentState": state_json(2, &f.d1_at_h1, &f.d1_fp),
    });
    assert!(
        resolve(&backdated)
            .unwrap_err()
            .to_string()
            .contains("already removed in an earlier policy state")
    );

    // Refused: pre-enrollment citation d2@h1.
    let pre_enroll = json!({
        "previousStates": [],
        "currentState": state_json(1, &f.d2_at_h1, &f.d2_fp),
    });
    assert!(
        resolve(&pre_enroll)
            .unwrap_err()
            .to_string()
            .contains("not active at cited chain state")
    );

    // Refused: device key posing under root signer name.
    let root_spoof = json!({
        "previousStates": [],
        "currentState": state_json(1, "root", &f.d2_fp),
    });
    assert!(
        resolve(&root_spoof)
            .unwrap_err()
            .to_string()
            .contains("disagrees with root key")
    );
}

#[test]
fn historical_authorization_builder_refills_targets_from_content_key_bundles() {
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
    let hist_bundle = json!({
        "contentKeyEpoch": 1,
        "linkSetManifestHash": hist_doc_mh,
        "targetHash": expected_target_hash,
        "targets": [target_obj],
    });
    let update = DocumentSyncUpdateWire {
        id: "u-hist-fallback".to_owned(),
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
            "targetHash": expected_target_hash,
            "dependencyManifestHashes": [ctr_mh],
        }),
        authorization_targets: None,
    };

    let map = build_document_write_authorizations_for_updates(
        crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(&doc_proj),
        crate::sync::runner::parse::HistoricalContentKeyBundlesRef::from_slice(&[hist_bundle]),
        &[update],
        &StringMap::new(),
    )
    .unwrap();
    let hist_key = document_authorization_key(&hist_doc_mh, &expected_target_hash);
    assert!(map.contains_key(&hist_key));
    assert!(map.get(&hist_key).unwrap().historical);
}

#[test]
fn detach_sighting_writes_persist_and_restore_across_restart() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    let _ = upsert_document(
        &mut storage,
        &DocumentRecord {
            app_kind: "note".to_owned(),
            local_id: "loc-att".to_owned(),
            document_id: Some("doc-att".to_owned()),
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
        },
    )
    .unwrap();

    persist_detach_sighting_writes(
        &mut storage,
        "note",
        "loc-att",
        "doc-att",
        &[
            ("slot-a".to_owned(), RemovedSlotSightingWrite::Record),
            ("slot-b".to_owned(), RemovedSlotSightingWrite::Record),
            ("slot-c".to_owned(), RemovedSlotSightingWrite::Keep),
        ],
        "2026-04-07T00:01:00.000Z",
    )
    .unwrap();
    assert_eq!(
        restore_attachment_slots(&mut storage, "note", "loc-att", "doc-att").unwrap(),
        vec!["slot-a".to_owned(), "slot-b".to_owned()]
    );

    persist_detach_sighting_writes(
        &mut storage,
        "note",
        "loc-att",
        "doc-att",
        &[
            ("slot-a".to_owned(), RemovedSlotSightingWrite::Forget),
            ("slot-b".to_owned(), RemovedSlotSightingWrite::Keep),
        ],
        "2026-04-07T00:02:00.000Z",
    )
    .unwrap();
    assert_eq!(
        restore_attachment_slots(&mut storage, "note", "loc-att", "doc-att").unwrap(),
        vec!["slot-b".to_owned()]
    );
}
