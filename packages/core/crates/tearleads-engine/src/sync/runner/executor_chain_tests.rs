//! Offline unit tests proving historical device-chain head verification across
//! device enrollment and removal (`register_synced_user_chain`, genesis and
//! incremental advances) through real `judge_and_apply_pulled_document_page`.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::identity_pins::UserDeviceChainCheckpoint;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::keying::device::progress::{
    AddedDevice, ChainAdvance, ChainDevice, HeldSigningKey, UserDeviceChain,
};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{create_document_with_peer_id, export_updates_since, get_import_blob_metadata};
use crate::materializer::DocumentMaterializationInput;
use crate::test_support::TestRng;

use crate::sync::documents::document_pull::{
    ApplyPulledPageInput, document_authorization_key, judge_and_apply_pulled_document_page,
};
use crate::sync::documents::document_sync_types::{
    DocumentSyncPullPageWire, DocumentSyncResponseWire, DocumentSyncUpdateWire, WriterKeyIdentity,
};
use crate::sync::documents::document_sync_wire::{
    DocumentWriteAuthorizationEvidence, WriterKeyMap,
};
use crate::sync::documents::document_write::{WriteHeaderSignInput, sign_write_header};
use crate::sync::hex_lower;
use crate::sync::keys::crypto_records::{DocumentUpdateRecordMeta, encrypt_document_loro_update};
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_logs::RecoveredDocumentDeks;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::trust::device_chain::{EpochSecretMap, SyncedUserDeviceChain};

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

#[allow(clippy::too_many_arguments)]
fn build_signed_note_wire_update(
    rng: &mut TestRng,
    doc_id: &str,
    org_id: &str,
    update_id: &str,
    dek: &[u8; 32],
    text: &str,
    writer_user_id: &str,
    writer_device_id: &str,
    writer_pub: &[u8],
    writer_secret: &[u8],
) -> DocumentSyncUpdateWire {
    let doc = create_document_with_peer_id(777).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, text).unwrap();
    let plaintext = export_updates_since(&doc, None).unwrap();
    let meta_vv = get_import_blob_metadata(&plaintext).unwrap();
    let env = encrypt_document_loro_update(
        &PureRustBulkCrypto,
        rng,
        dek,
        &DocumentUpdateRecordMeta {
            organization_id: org_id,
            document_id: doc_id,
            content_key_epoch: 1,
            update_id,
            partial_start_vv: &meta_vv.partial_start_version_vector,
            partial_end_vv: &meta_vv.partial_end_version_vector,
            dependency_vv: &meta_vv.dependency_version_vector,
        },
        &plaintext,
    )
    .unwrap();
    let manifest_hash = "3".repeat(64);
    let target_hash = "5".repeat(64);
    let deps = vec!["1".repeat(64)];
    let signed = sign_write_header(
        rng,
        &WriteHeaderSignInput {
            organization_id: org_id,
            object_kind: "document",
            object_id: doc_id,
            access_manifest_hash: &manifest_hash,
            content_key_epoch: 1,
            target_hash: &target_hash,
            content_record_id: update_id,
            nonce_domain_hash: &env.nonce_domain_hash,
            metadata_hash: &env.metadata_hash,
            ciphertext_hash: &env.ciphertext_hash,
            dependency_manifest_hashes: &deps,
            writer_user_id,
            writer_device_id,
            writer_public_key: writer_pub,
            signed_at: "2026-04-07T00:00:00.000Z",
        },
        writer_secret,
    )
    .unwrap();
    DocumentSyncUpdateWire {
        id: update_id.to_owned(),
        document_id: doc_id.to_owned(),
        access_epoch: 1,
        author_fingerprint: hex_lower(&sha256_bytes(writer_pub)),
        created_at: "2026-04-07T00:00:00.000Z".to_owned(),
        dependency_version_vector: meta_vv.dependency_version_vector,
        partial_start_version_vector: meta_vv.partial_start_version_vector,
        partial_end_version_vector: meta_vv.partial_end_version_vector,
        plaintext_hash: env.plaintext_hash,
        encrypted_data: env.encrypted_data,
        write_header: signed.header_json,
        authorization_targets: None,
    }
}

pub(in crate::sync) struct ChainFixture {
    pub(in crate::sync) root_pub: Vec<u8>,
    pub(in crate::sync) first_pub: Vec<u8>,
    pub(in crate::sync) first_secret: Vec<u8>,
    second_pub: Vec<u8>,
    second_secret: Vec<u8>,
    pub(in crate::sync) d1_id: &'static str,
    d2_id: &'static str,
    d1_fp: String,
    d2_fp: String,
    pub(in crate::sync) h1: String,
    h2: String,
    h3: String,
    pub(in crate::sync) synced_v1: SyncedUserDeviceChain,
    pub(in crate::sync) synced_v2_to_v3: SyncedUserDeviceChain,
}

fn make_chain_dev(device_id: &str, fp: &str, pub_k: &[u8], active: bool) -> ChainDevice {
    ChainDevice {
        device_id: device_id.to_owned(),
        signing_key_fingerprint: fp.to_owned(),
        encapsulation_key_fingerprint: "c".repeat(64),
        added_at: "2026-04-07T00:00:00.000Z".to_owned(),
        active,
        signing_public_key: HeldSigningKey::Bytes(pub_k.to_vec()),
    }
}

fn make_added_dev(device_id: &str, fp: &str, pub_k: &[u8], added_version: f64) -> AddedDevice {
    AddedDevice {
        device_id: device_id.to_owned(),
        signing_public_key: encode_canonical_base64(pub_k),
        signing_key_fingerprint: fp.to_owned(),
        encapsulation_public_key: String::new(),
        encapsulation_key_fingerprint: "c".repeat(64),
        added_at: "2026-04-07T00:00:00.000Z".to_owned(),
        added_version,
        removed_version: None,
    }
}

fn make_synced(
    root_fp: &str,
    head_ver: i64,
    head_hash: &str,
    devices: Vec<ChainDevice>,
    advance: ChainAdvance,
) -> SyncedUserDeviceChain {
    #[allow(clippy::cast_precision_loss)]
    let head_version = head_ver as f64;
    SyncedUserDeviceChain {
        chain: UserDeviceChain {
            user_id: "alice".to_owned(),
            root_signing_key_fingerprint: root_fp.to_owned(),
            root_recovery_key_fingerprint: "a".repeat(64),
            head_version,
            head_key_epoch: 1.0,
            head_user_encryption_key_fingerprint: "b".repeat(64),
            head_state_hash: Some(head_hash.to_owned()),
            devices,
            key_epoch_fingerprints: vec!["b".repeat(64)],
        },
        advance,
        checkpoint: UserDeviceChainCheckpoint {
            identity_trust_domain: "http://127.0.0.1".to_owned(),
            user_id: "alice".to_owned(),
            root_signing_key_fingerprint: root_fp.to_owned(),
            root_recovery_key_fingerprint: "a".repeat(64),
            version: head_ver,
            state_hash: head_hash.to_owned(),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
        },
    }
}

pub(in crate::sync) fn build_chain_fixture() -> ChainFixture {
    let (root_pub, _) = ml_dsa87_keygen(&[20; 32]).unwrap();
    let (first_pub, first_secret) = ml_dsa87_keygen(&[21; 32]).unwrap();
    let (second_pub, second_secret) = ml_dsa87_keygen(&[22; 32]).unwrap();
    let root_fp = hex_lower(&sha256_bytes(&root_pub));
    let d1_fp = hex_lower(&sha256_bytes(&first_pub));
    let d2_fp = hex_lower(&sha256_bytes(&second_pub));
    let d1_id = "11111111-1111-4111-8111-111111111111";
    let d2_id = "22222222-2222-4222-8222-222222222222";
    let (h1_bytes, h2_bytes, h3_bytes) = ([0x11_u8; 32], [0x22_u8; 32], [0x33_u8; 32]);
    let (h1, h2, h3) = (
        hex_lower(&h1_bytes),
        hex_lower(&h2_bytes),
        hex_lower(&h3_bytes),
    );
    let synced_v1 = make_synced(
        &root_fp,
        1,
        &h1,
        vec![make_chain_dev(d1_id, &d1_fp, &first_pub, true)],
        ChainAdvance {
            head: None,
            state_hashes: vec![h1_bytes],
            removals: Vec::new(),
            added_devices: vec![make_added_dev(d1_id, &d1_fp, &first_pub, 1.0)],
            opened_key_epochs: Vec::new(),
        },
    );
    let synced_v2_to_v3 = make_synced(
        &root_fp,
        3,
        &h3,
        vec![
            make_chain_dev(d1_id, &d1_fp, &first_pub, false),
            make_chain_dev(d2_id, &d2_fp, &second_pub, true),
        ],
        ChainAdvance {
            head: None,
            state_hashes: vec![h2_bytes, h3_bytes],
            removals: vec![(0, 3.0)],
            added_devices: vec![make_added_dev(d2_id, &d2_fp, &second_pub, 2.0)],
            opened_key_epochs: Vec::new(),
        },
    );
    ChainFixture {
        root_pub,
        first_pub,
        first_secret,
        second_pub,
        second_secret,
        d1_id,
        d2_id,
        d1_fp,
        d2_fp,
        h1,
        h2,
        h3,
        synced_v1,
        synced_v2_to_v3,
    }
}

fn make_single_update_page(update: DocumentSyncUpdateWire) -> DocumentSyncResponseWire {
    let uid = update.id.clone();
    DocumentSyncResponseWire {
        document_id: "doc-chain".to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some("0/1".to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            has_more: false,
            next_cursor: None,
            processed_cursor_missing: false,
            committed_version_vector: None,
            through_update_count: 1,
            through_update_id: Some(uid),
        },
        updates: vec![update],
    }
}

fn make_doc_auths() -> StringMap<DocumentWriteAuthorizationEvidence> {
    StringMap::from([(
        document_authorization_key(&"3".repeat(64), &"5".repeat(64)),
        DocumentWriteAuthorizationEvidence::single_direct_container(
            "doc-chain",
            "org-1",
            &"3".repeat(64),
            &"5".repeat(64),
            "ctr-1",
            &"1".repeat(64),
            &[json!({"accessLevel": "write", "subjectId": "alice", "subjectType": "user"})],
            false,
        ),
    )])
}

fn run_single_update_pull(
    storage: &mut NativeSqliteConnection,
    update: DocumentSyncUpdateWire,
    dek: &[u8; 32],
    keys: &WriterKeyMap,
    auths: &StringMap<DocumentWriteAuthorizationEvidence>,
) -> Result<
    crate::sync::documents::document_sync_types::AppliedPullPageOutcome,
    crate::sync::SyncError,
> {
    let recovered_deks = RecoveredDocumentDeks {
        by_epoch: EpochSecretMap::from([(1_u32, Zeroizing::new(*dek))]),
    };
    let mat_input = DocumentMaterializationInput {
        local_id: "loc-chain",
        document_id: Some("doc-chain"),
        organization_id: Some("org-1"),
        container_id: Some("ctr-1"),
        icon: None,
        updated_at: "2026-04-07T00:03:00.000Z",
    };
    let apply_input = ApplyPulledPageInput {
        app_kind: "note",
        local_id: "loc-chain",
        organization_id: "org-1",
        own_peer_id: 99,
        deks: &recovered_deks,
        writer_public_keys: keys,
        document_authorizations: auths,
        is_first_page: true,
        sent_processed_cursor: None,
        rebuild_budget_bytes: None,
        new_row_salt: None,
        projection_metadata: Some(&mat_input),
        now_iso: "2026-04-07T00:03:00.000Z",
    };
    judge_and_apply_pulled_document_page(
        storage,
        &PureRustBulkCrypto,
        &make_single_update_page(update),
        &apply_input,
    )
}

#[test]
fn document_pull_verifies_earlier_chain_head_after_advance_and_refuses_revoked_or_pre_enroll() {
    let f = build_chain_fixture();
    let mut exec =
        DefaultSyncLaneExecutor::new(make_author(1), CallerUnwrapKeys::default(), "note", 99);
    exec.register_synced_user_chain(&f.root_pub, &f.synced_v1)
        .unwrap();
    exec.register_synced_user_chain(&f.root_pub, &f.synced_v2_to_v3)
        .unwrap();

    let d1_at_h1 = device_signer_name(f.d1_id, &f.h1).unwrap();
    let d1_at_h2 = device_signer_name(f.d1_id, &f.h2).unwrap();
    let d1_at_h3 = device_signer_name(f.d1_id, &f.h3).unwrap();
    let d2_at_h1 = device_signer_name(f.d2_id, &f.h1).unwrap();
    let d2_at_h2 = device_signer_name(f.d2_id, &f.h2).unwrap();
    let keys = exec.signer_public_keys();
    for (signer, fp, expected) in [
        (&d1_at_h1, &f.d1_fp, true),
        (&d1_at_h2, &f.d1_fp, true),
        (&d1_at_h3, &f.d1_fp, false),
        (&d2_at_h1, &f.d2_fp, false),
        (&d2_at_h2, &f.d2_fp, true),
    ] {
        assert_eq!(
            keys.contains_key(&WriterKeyIdentity::new("alice", signer, fp)),
            expected
        );
    }

    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    let dek = [0x42_u8; 32];
    let auths = make_doc_auths();
    let mut rng = TestRng(55);
    let v1_uid = "11111111-1111-4111-8111-111111111101";
    let historical = build_signed_note_wire_update(
        &mut rng,
        "doc-chain",
        "org-1",
        v1_uid,
        &dek,
        "Written at v1 before chain advanced",
        "alice",
        &d1_at_h1,
        &f.first_pub,
        &f.first_secret,
    );
    let applied = run_single_update_pull(&mut storage, historical, &dek, keys, &auths).unwrap();
    assert_eq!(applied.accepted_update_ids, vec![v1_uid.to_owned()]);
    assert_eq!(
        get_document_projection(&mut storage, "loc-chain")
            .unwrap()
            .unwrap()
            .title,
        "Written at v1 before chain advanced"
    );

    for (uid, signer_name, pub_k, secret_k) in [
        (
            "22222222-2222-4222-8222-222222222202",
            &d1_at_h3,
            &f.first_pub,
            &f.first_secret,
        ),
        (
            "33333333-3333-4333-8333-333333333303",
            &d2_at_h1,
            &f.second_pub,
            &f.second_secret,
        ),
    ] {
        let forged = build_signed_note_wire_update(
            &mut rng,
            "doc-chain",
            "org-1",
            uid,
            &dek,
            "Forged citation",
            "alice",
            signer_name,
            pub_k,
            secret_k,
        );
        let err = run_single_update_pull(&mut storage, forged, &dek, keys, &auths).unwrap_err();
        assert!(
            err.to_string()
                .contains("missing verified writer public key"),
            "update {uid} citing invalid device-chain state {signer_name} failed for wrong reason: {err}"
        );
    }
}
