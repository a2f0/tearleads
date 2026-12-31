#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_client::repos::verdicts::{
    DocumentVoidStage, get_document_sync_progress, list_final_void_update_ids,
    list_recorded_import_voids,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_dsa87_keygen;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
    get_import_blob_metadata,
};
use crate::sync::crypto_records::{
    DocumentUpdateRecordMeta, compute_document_content_record_ciphertext_hash,
    encrypt_document_loro_update,
};
use crate::sync::device_chain::EpochSecretMap;
use crate::sync::document_pull::{
    ApplyPulledPageInput, DOCUMENT_VERDICT_JUDGE, document_authorization_key,
    judge_and_apply_pulled_document_page,
};
use crate::sync::document_sync_wire::{
    DirectContainerAuthFixture, DocumentSyncPullPageWire, DocumentSyncResponseWire,
    DocumentSyncUpdateWire, DocumentWriteAuthorizationEvidence, WriterKeyIdentity, WriterKeyMap,
};
use crate::sync::document_write::{WriteHeaderSignInput, sign_write_header};
use crate::sync::projections_logs::RecoveredDocumentDeks;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

#[derive(Clone, Copy)]
pub(crate) struct WireUpdateTarget<'a> {
    pub(crate) doc_id: &'a str,
    pub(crate) org_id: &'a str,
    pub(crate) update_id: &'a str,
    pub(crate) epoch: u32,
}

impl<'a> WireUpdateTarget<'a> {
    pub(crate) const fn new(
        doc_id: &'a str,
        org_id: &'a str,
        update_id: &'a str,
        epoch: u32,
    ) -> Self {
        Self {
            doc_id,
            org_id,
            update_id,
            epoch,
        }
    }
}

pub(crate) fn build_encrypted_wire_update(
    rng: &mut TestRng,
    target: WireUpdateTarget<'_>,
    dek: &[u8; 32],
    plaintext: &[u8],
    (writer_pub, writer_priv): (&[u8], &[u8]),
    tamper_ciphertext: bool,
) -> DocumentSyncUpdateWire {
    let crypto = PureRustBulkCrypto;
    let manifest_hash = "3".repeat(64);
    let target_hash = "5".repeat(64);
    let deps = vec!["1".repeat(64)];
    let (start_vv, end_vv, dep_vv) = get_import_blob_metadata(plaintext)
        .map(|m| {
            (
                m.partial_start_version_vector,
                m.partial_end_version_vector,
                m.dependency_version_vector,
            )
        })
        .unwrap_or_default();
    let meta = DocumentUpdateRecordMeta {
        organization_id: target.org_id,
        document_id: target.doc_id,
        content_key_epoch: target.epoch,
        update_id: target.update_id,
        partial_start_vv: &start_vv,
        partial_end_vv: &end_vv,
        dependency_vv: &dep_vv,
    };
    let mut env = encrypt_document_loro_update(&crypto, rng, dek, &meta, plaintext).unwrap();
    if tamper_ciphertext {
        let mut parsed: Value = serde_json::from_str(&env.encrypted_data).unwrap();
        let ct_str = parsed["ciphertext"].as_str().unwrap();
        let mut ct = decode_canonical_base64(ct_str).unwrap();
        ct[0] ^= 0xff;
        parsed["ciphertext"] = Value::String(encode_canonical_base64(&ct));
        env.encrypted_data = serde_json::to_string(&parsed).unwrap();
        env.ciphertext_hash = compute_document_content_record_ciphertext_hash(&env.encrypted_data);
    }
    let signed = sign_write_header(
        rng,
        &WriteHeaderSignInput {
            organization_id: target.org_id,
            object_kind: "document",
            object_id: target.doc_id,
            access_manifest_hash: &manifest_hash,
            content_key_epoch: target.epoch,
            target_hash: &target_hash,
            content_record_id: target.update_id,
            nonce_domain_hash: &env.nonce_domain_hash,
            metadata_hash: &env.metadata_hash,
            ciphertext_hash: &env.ciphertext_hash,
            dependency_manifest_hashes: &deps,
            writer_user_id: "writer-1",
            writer_device_id: "dev-1",
            writer_public_key: writer_pub,
            signed_at: "2026-04-01T00:00:00.000Z",
        },
        writer_priv,
    )
    .unwrap();
    DocumentSyncUpdateWire {
        id: target.update_id.to_owned(),
        document_id: target.doc_id.to_owned(),
        access_epoch: target.epoch,
        author_fingerprint: hex_lower(&sha256_bytes(writer_pub)),
        created_at: "2026-04-01T00:00:00.000Z".to_owned(),
        dependency_version_vector: dep_vv,
        partial_start_version_vector: start_vv,
        partial_end_version_vector: end_vv,
        plaintext_hash: env.plaintext_hash,
        encrypted_data: env.encrypted_data,
        write_header: signed.header_json,
        authorization_targets: None,
    }
}

pub(crate) fn make_single_dek(dek: [u8; 32]) -> RecoveredDocumentDeks {
    let mut map = EpochSecretMap::new();
    map.insert(1, Zeroizing::new(dek));
    RecoveredDocumentDeks { by_epoch: map }
}

pub(crate) fn make_valid_note_update_bytes() -> Vec<u8> {
    let doc = create_document_with_peer_id(303).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "Valid survivor").unwrap();
    export_updates_since(&doc, None).unwrap()
}

pub(crate) fn make_doc_auths(
    doc_id: &str,
    org_id: &str,
    writer_user_id: &str,
    access_level: &str,
) -> StringMap<DocumentWriteAuthorizationEvidence> {
    let (mh, th, ch) = ("3".repeat(64), "5".repeat(64), "1".repeat(64));
    let spec = DirectContainerAuthFixture::new(doc_id, org_id, &mh, &th, "ctr-auth-1", &ch);
    let grants =
        [json!({"accessLevel": access_level, "subjectId": writer_user_id, "subjectType": "user"})];
    let ev = DocumentWriteAuthorizationEvidence::single_direct_container(&spec, &grants);
    let mut map = StringMap::new();
    map.insert(document_authorization_key(&mh, &th), ev);
    map
}

pub(crate) fn make_writer_keys(user_id: &str, device_id: &str, pub_k: Vec<u8>) -> WriterKeyMap {
    let mut map = WriterKeyMap::new();
    let fp = hex_lower(&sha256_bytes(&pub_k));
    map.insert(WriterKeyIdentity::new(user_id, device_id, &fp), pub_k);
    map
}

pub(crate) fn make_apply_input<'a>(
    local_id: &'a str,
    deks: &'a RecoveredDocumentDeks,
    writer_keys: &'a WriterKeyMap,
    doc_auths: &'a StringMap<DocumentWriteAuthorizationEvidence>,
    rebuild_budget_bytes: Option<usize>,
    now_iso: &'a str,
) -> ApplyPulledPageInput<'a> {
    ApplyPulledPageInput {
        app_kind: "notes",
        local_id,
        organization_id: "org-1",
        own_peer_id: 999,
        deks,
        writer_public_keys: writer_keys,
        document_authorizations: doc_auths,
        is_first_page: true,
        sent_processed_cursor: None,
        rebuild_budget_bytes,
        new_row_salt: None,
        projection_metadata: None,
        now_iso,
    }
}

#[test]
fn commitment_mismatch_never_voids_while_corrupt_ciphertext_voids_without_stalling() {
    let dir = TempTestDir::new("voids-commitment");
    let mut db = open_chacha_db(&dir, "voids.db", 0x54);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(23);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x63_u8; 32]).unwrap();
    let real_dek = [0x88_u8; 32];
    let valid_bytes = make_valid_note_update_bytes();

    let u_bad_ct = build_encrypted_wire_update(
        &mut rng,
        WireUpdateTarget::new("doc-v", "org-1", "44444444-4444-4444-8444-444444444444", 1),
        &real_dek,
        &valid_bytes,
        (&pub_k, &priv_k),
        true,
    );
    let u_good = build_encrypted_wire_update(
        &mut rng,
        WireUpdateTarget::new("doc-v", "org-1", "55555555-5555-4555-8555-555555555555", 1),
        &real_dek,
        &valid_bytes,
        (&pub_k, &priv_k),
        false,
    );
    let resp = DocumentSyncResponseWire {
        document_id: "doc-v".to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some("0/1".to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            through_update_count: 2,
            through_update_id: Some(u_good.id.clone()),
            ..DocumentSyncPullPageWire::default()
        },
        updates: vec![u_bad_ct.clone(), u_good.clone()],
    };
    let writer_keys = make_writer_keys("writer-1", "dev-1", pub_k);
    let doc_auths = make_doc_auths("doc-v", "org-1", "writer-1", "write");

    // 1. ContentKeyCommitment.tla: wrong DEK MUST error out and NEVER record a void!
    let wrong_deks = make_single_dek([0x99_u8; 32]);
    let err = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &resp,
        &make_apply_input(
            "loc-v",
            &wrong_deks,
            &writer_keys,
            &doc_auths,
            None,
            "2026-04-01T00:00:00Z",
        ),
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::Crypto(_)));
    assert_eq!(
        list_final_void_update_ids(&mut db, "doc-v", DOCUMENT_VERDICT_JUDGE)
            .unwrap()
            .len(),
        0,
        "wrong DEK must NEVER record a void verdict"
    );

    // 2. Real DEK: corrupt ciphertext voids (Decrypt), does NOT stall u_good, advances cursor!
    let real_deks = make_single_dek(real_dek);
    let out = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &resp,
        &make_apply_input(
            "loc-v",
            &real_deks,
            &writer_keys,
            &doc_auths,
            None,
            "2026-04-01T00:00:01Z",
        ),
    )
    .unwrap();
    assert_eq!(out.voided_update_ids, vec![u_bad_ct.id.clone()]);
    assert_eq!(out.accepted_update_ids, vec![u_good.id.clone()]);
    assert_eq!(
        list_final_void_update_ids(&mut db, "doc-v", DOCUMENT_VERDICT_JUDGE).unwrap(),
        vec![u_bad_ct.id]
    );
}

pub(crate) fn seed_own_peer_tail(db: &mut tearleads_sqlite::NativeSqliteConnection) {
    let own_doc = create_document_with_peer_id(999).unwrap();
    initialize_document_kind(&own_doc, "note").unwrap();
    set_document_text(&own_doc, "own local original").unwrap();
    let own_bytes = export_updates_since(&own_doc, None).unwrap();
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: "hist-own-1".to_owned(),
            app_kind: "notes".to_owned(),
            local_id: "loc-b".to_owned(),
            update_data: encode_base64(&own_bytes),
            created_at: "2026-04-01T00:00:00Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Local,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();
}

fn build_budget_test_page(
    rng: &mut TestRng,
    real_dek: &[u8; 32],
    pub_k: &[u8],
    priv_k: &[u8],
) -> (
    DocumentSyncResponseWire,
    DocumentSyncUpdateWire,
    DocumentSyncUpdateWire,
    DocumentSyncUpdateWire,
) {
    let valid_bytes = make_valid_note_update_bytes();
    let forged_peer_doc = create_document_with_peer_id(999).unwrap();
    initialize_document_kind(&forged_peer_doc, "note").unwrap();
    set_document_text(&forged_peer_doc, "EVIL FORGED REUSE OF PEER 999").unwrap();
    let reused_delta = export_updates_since(&forged_peer_doc, None).unwrap();

    let d_before = create_document_with_peer_id(202).unwrap();
    initialize_document_kind(&d_before, "note").unwrap();
    set_document_text(&d_before, "accepted before bad").unwrap();
    let before_bytes = export_updates_since(&d_before, None).unwrap();
    let u_before = build_encrypted_wire_update(
        rng,
        WireUpdateTarget::new("doc-b", "org-1", "55555555-5555-4555-8555-555555555555", 1),
        real_dek,
        &before_bytes,
        (pub_k, priv_k),
        false,
    );
    let u_bad_loro = build_encrypted_wire_update(
        rng,
        WireUpdateTarget::new("doc-b", "org-1", "66666666-6666-4666-8666-666666666666", 1),
        real_dek,
        &reused_delta,
        (pub_k, priv_k),
        false,
    );
    let u_after_bad = build_encrypted_wire_update(
        rng,
        WireUpdateTarget::new("doc-b", "org-1", "77777777-7777-4777-8777-777777777777", 1),
        real_dek,
        &valid_bytes,
        (pub_k, priv_k),
        false,
    );
    let resp = DocumentSyncResponseWire {
        document_id: "doc-b".to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some("0/2".to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            through_update_count: 3,
            through_update_id: Some(u_after_bad.id.clone()),
            ..DocumentSyncPullPageWire::default()
        },
        updates: vec![u_before.clone(), u_bad_loro.clone(), u_after_bad.clone()],
    };
    (resp, u_before, u_bad_loro, u_after_bad)
}

#[test]
fn scratch_rebuild_budget_exhaustion_defers_remaining_updates_and_holds_cursor() {
    let dir = TempTestDir::new("voids-budget");
    let mut db = open_chacha_db(&dir, "budget.db", 0x57);
    let crypto = PureRustBulkCrypto;
    let mut rng = TestRng(27);
    let (pub_k, priv_k) = ml_dsa87_keygen(&[0x65_u8; 32]).unwrap();
    let real_dek = [0x89_u8; 32];
    let real_deks = make_single_dek(real_dek);

    seed_own_peer_tail(&mut db);
    let (resp_budget, u_before, u_bad_loro, u_after_bad) =
        build_budget_test_page(&mut rng, &real_dek, &pub_k, &priv_k);
    let writer_keys = make_writer_keys("writer-1", "dev-1", pub_k);
    let doc_auths = make_doc_auths("doc-b", "org-1", "writer-1", "admin");

    let out_budget = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &resp_budget,
        &make_apply_input(
            "loc-b",
            &real_deks,
            &writer_keys,
            &doc_auths,
            Some(0),
            "2026-04-01T00:00:02Z",
        ),
    )
    .unwrap();
    assert_eq!(out_budget.accepted_update_ids, vec![u_before.id.clone()]);
    assert_eq!(out_budget.voided_update_ids, vec![u_bad_loro.id.clone()]);
    assert_eq!(out_budget.preempted_update_ids, vec![u_bad_loro.id.clone()]);
    assert_eq!(out_budget.deferred_update_ids, vec![u_after_bad.id.clone()]);
    assert!(out_budget.has_more);
    // Cursor MUST NOT advance past deferred updates (no progress row or None cursor)!
    let prog_cursor = get_document_sync_progress(&mut db, "notes", "loc-b")
        .unwrap()
        .and_then(|p| p.through_update_id);
    assert!(prog_cursor.is_none());
    let all_voids =
        list_recorded_import_voids(&mut db, "notes", "loc-b", DOCUMENT_VERDICT_JUDGE).unwrap();
    assert!(
        all_voids
            .iter()
            .any(|v| v.update_id == u_bad_loro.id && v.stage == DocumentVoidStage::LoroImport)
    );

    // Re-pulling the exact same page after deferral MUST succeed idempotently
    // without a PK collision on `remote:{u_before.id}`, skip the known void,
    // accept `u_after_bad`, and advance the processed cursor!
    let out_retry = judge_and_apply_pulled_document_page(
        &mut db,
        &crypto,
        &resp_budget,
        &make_apply_input(
            "loc-b",
            &real_deks,
            &writer_keys,
            &doc_auths,
            None,
            "2026-04-01T00:00:03Z",
        ),
    )
    .unwrap();
    assert_eq!(
        out_retry.accepted_update_ids,
        vec![u_before.id, u_after_bad.id.clone()]
    );
    assert_eq!(out_retry.deferred_update_ids.len(), 0);
    assert!(!out_retry.has_more);
    let prog_after = get_document_sync_progress(&mut db, "notes", "loc-b")
        .unwrap()
        .unwrap();
    assert_eq!(
        prog_after.through_update_id.as_deref(),
        Some(u_after_bad.id.as_str())
    );
}

/// Builds a single Loro update blob whose `partial_start_vv` is empty, containing
/// valid ops from peer 777 (no missing deps) PLUS ops from peer 888 depending on
/// an absent peer 887. `LoroDoc::import` applies peer 777's text into `scratch`
/// before returning `pending` (`UnresolvedDependencies`).
pub(crate) fn build_partial_taint_loro_blob() -> Vec<u8> {
    let forged = create_document_with_peer_id(887).unwrap();
    initialize_document_kind(&forged, "note").unwrap();
    set_document_text(&forged, "missing dep").unwrap();
    forged.commit();
    let vv_missing = encode_version_vector(&forged);

    let taint = create_document_with_peer_id(777).unwrap();
    initialize_document_kind(&taint, "note").unwrap();
    set_document_text(&taint, "FORGED TEXT MUST NEVER RENDER").unwrap();
    taint.commit();
    forged
        .import(&export_updates_since(&taint, None).unwrap())
        .unwrap();
    forged.set_peer_id(888).unwrap();
    set_document_text(&forged, "depends on missing 887").unwrap();
    forged.commit();
    export_updates_since(&forged, Some(&vv_missing)).unwrap()
}
