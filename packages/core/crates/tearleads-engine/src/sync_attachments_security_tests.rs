#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, commit_bound_attachment_projection,
    list_pending_attachments, upsert_pending_attachment,
};
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentUploadInput, AttachmentUploadOutcome, BlobWriteHeaderSignInput,
    DocumentAttachmentSlotIntent, HydrateAttachmentsInput, VerifiedDocumentBindVersion,
    hydrate_document_attachments, prepare_blob_encryption, reconcile_removed_attachment_slots,
    sign_blob_attachment_write_header, upload_and_bind_document_attachment,
};
use crate::sync::document_sync_wire::{DocumentWriteAuthorizationEvidence, WriterKeyIdentity};
use crate::sync::hex_lower;
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{
    AttachmentTestFixture, FixedClock, TempTestDir, TestRng, build_signed_attachment_summary_json,
    open_chacha_db, raw_resp, staged_pending_attachment,
};

fn binding_list_entry(blob_id: &str, write_header: &Value, target_hash: &str) -> Value {
    json!([{
        "bindingId": "bind-sec-1",
        "blobId": blob_id,
        "slotId": "slot-sec",
        "previousBindingId": Value::Null,
        "documentManifestHash": "1".repeat(64),
        "bindingEvent": {},
        "writeHeader": write_header,
        "blobKekTargets": { "blobKeyTargetHash": target_hash, "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": target_hash },
        "contentKeyBundle": { "contentKeyEpoch": 1, "targets": [] },
    }])
}

fn make_upload_input<'a>(
    pending: PendingAttachmentRecord,
    document_id: &'a str,
    fx: &'a AttachmentTestFixture,
) -> AttachmentUploadInput<'a> {
    AttachmentUploadInput {
        pending,
        document_id,
        expected_binding_id: None,
        initial_access: fx.access(&"1".repeat(64), &"a".repeat(64)),
        signer: fx.signer(),
        carried_document_sync: None,
        now_iso: "2026-04-01T00:00:05.000Z",
    }
}

#[test]
#[allow(clippy::too_many_lines)]
fn already_bound_adoption_rejects_wrong_signer_and_corrupted_ml_dsa87_signature() {
    let dir = TempTestDir::new("att-adopt-forgery");
    let mut db = open_chacha_db(&dir, "att.db", 0x51);
    let mut rng = TestRng(0x81);
    let owner_fx = AttachmentTestFixture::new(&mut rng);
    let attacker_fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);

    let payload = b"self-authored attachment payload bytes";
    let blob_id = "88888888-8888-4888-8888-888888888888";
    let mut store = MemoryBlobStore::new();
    store.write_blob("blob/sec-1", payload).unwrap();
    let pending = staged_pending_attachment(
        "loc-sec",
        "slot-sec",
        "blob/sec-1",
        payload,
        blob_id,
        "stage-gone-1",
    );
    upsert_pending_attachment(&mut db, &pending).unwrap();

    let plan = prepare_blob_encryption(
        &crypto,
        "org-1",
        blob_id,
        1,
        &[0x77_u8; 32],
        &[0x33_u8; 12],
        &SliceBlobSource(payload),
    )
    .unwrap();
    let sign_in = BlobWriteHeaderSignInput {
        organization_id: "org-1",
        blob_id,
        blob_access_manifest_hash: &"a".repeat(64),
        content_key_epoch: 1,
        target_hash: &"b".repeat(64),
        nonce_domain_hash: &plan.nonce_domain_hash,
        metadata_hash: &plan.metadata_hash,
        encrypted_sha256: &plan.encrypted_sha256,
        authorizing_container_manifest_hashes: &["c".repeat(64)],
        signed_at: "2026-04-01T00:00:00.000Z",
    };

    let gone = json!({ "code": "multipart_blob_stage_not_found", "error": "gone" });
    // 1. Validly signed by a DIFFERENT ML-DSA-87 keypair -> MUST reject on fingerprint!
    let wrong_signer_hdr =
        sign_blob_attachment_write_header(&mut rng, &attacker_fx.signer(), &sign_in).unwrap();
    let mut http_wrong_key = ScriptedHttp::new(vec![
        json_resp(404, &gone),
        json_resp(
            200,
            &binding_list_entry(blob_id, &wrong_signer_hdr.header_json, &"b".repeat(64)),
        ),
    ]);
    let mut client_wrong = authed_client(&mut http_wrong_key, &clock);
    let err_wrong = upload_and_bind_document_attachment(
        &mut db,
        &mut client_wrong,
        &mut store,
        &crypto,
        &mut rng,
        make_upload_input(pending.clone(), "doc-sec", &owner_fx),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap_err();
    assert!(matches!(err_wrong, SyncError::Keying(_)));
    assert_eq!(
        list_pending_attachments(&mut db, "loc-sec").unwrap().len(),
        1
    );

    // 2. Owner's own writerKeyFingerprint + matching hashes, 1 bit flipped in ML-DSA-87 signature!
    let mut forged_hdr =
        sign_blob_attachment_write_header(&mut rng, &owner_fx.signer(), &sign_in).unwrap();
    let orig_sig_b64 = forged_hdr.header_json["signature"].as_str().unwrap();
    let mut sig_bytes = decode_canonical_base64(orig_sig_b64).unwrap();
    sig_bytes[0] ^= 0x01;
    forged_hdr.header_json["signature"] = Value::String(encode_canonical_base64(&sig_bytes));

    let mut http_bad_sig = ScriptedHttp::new(vec![
        json_resp(404, &gone),
        json_resp(
            200,
            &binding_list_entry(blob_id, &forged_hdr.header_json, &"b".repeat(64)),
        ),
    ]);
    let mut client_bad_sig = authed_client(&mut http_bad_sig, &clock);
    let err_sig = upload_and_bind_document_attachment(
        &mut db,
        &mut client_bad_sig,
        &mut store,
        &crypto,
        &mut rng,
        make_upload_input(pending, "doc-sec", &owner_fx),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap_err();
    assert!(
        matches!(err_sig, SyncError::Crypto(ref msg) if msg.contains("ML-DSA-87 signature invalid")),
        "expected ML-DSA-87 signature refusal, got {err_sig:?}"
    );
    assert_eq!(
        list_pending_attachments(&mut db, "loc-sec").unwrap().len(),
        1
    );
}

#[test]
fn upload_exhausts_after_max_document_changed_conflicts() {
    let dir = TempTestDir::new("att-doc-changed-exhausted");
    let mut db = open_chacha_db(&dir, "att.db", 0x52);
    let mut rng = TestRng(0x82);
    let fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);

    let payload = b"exhausted document version retries";
    let blob_id = "99999999-9999-4999-8999-999999999999";
    let mut store = MemoryBlobStore::new();
    store.write_blob("blob/ex-1", payload).unwrap();
    let pending = staged_pending_attachment(
        "loc-ex",
        "slot-ex",
        "blob/ex-1",
        payload,
        blob_id,
        "stage-ex-1",
    );
    upsert_pending_attachment(&mut db, &pending).unwrap();

    let plan = prepare_blob_encryption(
        &crypto,
        "org-1",
        blob_id,
        1,
        &[0x77_u8; 32],
        &[0x33_u8; 12],
        &SliceBlobSource(payload),
    )
    .unwrap();
    let mut responses = vec![json_resp(
        200,
        &json!({
            "stageId": "stage-ex-1",
            "uploadId": "up-ex-1",
            "organizationId": "org-1",
            "byteLength": plan.encrypted_byte_length,
            "sha256": plan.encrypted_sha256,
            "completed": true,
            "expiresAt": "2026-04-02T00:00:00.000Z",
            "uploadedParts": [{
                "partNumber": 1,
                "byteLength": plan.encrypted_byte_length,
                "etag": "\"etag-1\"",
            }],
        }),
    )];
    for _ in 0..4 {
        responses.push(json_resp(
            409,
            &json!({ "code": "attachment_document_changed", "error": "advanced" }),
        ));
    }
    let mut http = ScriptedHttp::new(responses);
    let mut client = authed_client(&mut http, &clock);
    let mut ver_calls = 0_u32;
    let outcome = upload_and_bind_document_attachment(
        &mut db,
        &mut client,
        &mut store,
        &crypto,
        &mut rng,
        make_upload_input(pending, "doc-ex", &fx),
        |_c| unreachable!(),
        |_c, _| {
            ver_calls += 1;
            Ok(Some(VerifiedDocumentBindVersion {
                document_version_vector: format!("vv-{ver_calls}"),
                processed_through_update_id: None,
            }))
        },
    )
    .unwrap();
    assert!(matches!(
        outcome,
        AttachmentUploadOutcome::DocumentChangedExhausted
    ));
    assert_eq!(ver_calls, 4);
    assert_eq!(
        list_pending_attachments(&mut db, "loc-ex").unwrap().len(),
        1
    );
}

#[test]
fn commit_bound_attachment_projection_preserves_concurrently_replaced_pending_row() {
    let dir = TempTestDir::new("att-cond-delete");
    let mut db = open_chacha_db(&dir, "att.db", 0x53);

    let newer = staged_pending_attachment(
        "loc-race",
        "slot-race",
        "blob/new-copy",
        b"newer slot payload",
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "stage-new",
    );
    upsert_pending_attachment(&mut db, &newer).unwrap();

    // Older upload completes and commits its projection -> MUST NOT delete newer pending row!
    commit_bound_attachment_projection(
        &mut db,
        &AttachmentBlobProjectionRecord {
            local_id: "loc-race".to_owned(),
            slot_id: "slot-race".to_owned(),
            blob_id: Some("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".to_owned()),
            storage_key: "blob/old-copy".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: 12,
            content_sha256: "f".repeat(64),
            updated_at: "2026-04-01T00:00:10.000Z".to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    let remaining = list_pending_attachments(&mut db, "loc-race").unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].storage_key, "blob/new-copy");
}

#[test]
#[allow(clippy::too_many_lines)]
fn hydrate_rejects_tampered_ciphertext_disagreeing_with_write_header_hash() {
    let dir = TempTestDir::new("att-hydrate-ct-mismatch");
    let mut db = open_chacha_db(&dir, "att.db", 0x54);
    let mut rng = TestRng(0x84);
    let fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);

    let blob_id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let (doc_manifest, target_digest, ctr_manifest) =
        ("a".repeat(64), "c".repeat(64), "b".repeat(64));
    let plaintext = b"authentic attachment bytes";
    let plan = prepare_blob_encryption(
        &crypto,
        "org-1",
        blob_id,
        1,
        &[0x99_u8; 32],
        &[0x44_u8; 12],
        &SliceBlobSource(plaintext),
    )
    .unwrap();
    let summary_json = build_signed_attachment_summary_json(
        &fx,
        &mut rng,
        blob_id,
        "bind-ct-1",
        "doc-ct-1",
        "slot-1",
        &doc_manifest,
        &ctr_manifest,
        &[0x99_u8; 32],
        &plan,
    );

    // Dishonest API serves different bytes whose descriptor sha256 matches those bytes,
    // bypassing transport sha256 check -> MUST be caught against signed writeHeader.ciphertextHash!
    let tampered = b"dishonest server substituted blob bytes".to_vec();
    let tampered_sha = hex_lower(&sha256_bytes(&tampered));
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &summary_json),
        json_resp(
            200,
            &json!({
                "blobId": blob_id,
                "byteLength": tampered.len(),
                "sha256": tampered_sha,
                "source": { "kind": "api" },
            }),
        ),
        raw_resp(200, tampered),
    ]);
    let mut client = authed_client(&mut http, &clock);
    let doc_auth = DocumentWriteAuthorizationEvidence::single_direct_container(
        "doc-ct-1",
        "org-1",
        &doc_manifest,
        &target_digest,
        "ctr-1",
        &ctr_manifest,
        &[json!({
            "subjectType": "user",
            "subjectId": "user-test",
            "accessLevel": "write",
        })],
        false,
    );
    let mut signer_pks = BTreeMap::new();
    signer_pks.insert(
        WriterKeyIdentity {
            writer_user_id: "user-test".to_owned(),
            writer_device_id: "dev-test".to_owned(),
            writer_key_fingerprint: fx.dsa_fp.clone(),
        },
        fx.dsa_pk.clone(),
    );
    let mut keks = BTreeMap::new();
    keks.insert("cke-1".to_owned(), Zeroizing::new(fx.container_kek));
    let mut store = MemoryBlobStore::new();
    let mut rejected = BTreeSet::new();

    let err = hydrate_document_attachments(
        &mut db,
        &mut client,
        &mut store,
        &crypto,
        HydrateAttachmentsInput {
            local_id: "loc-ct-1",
            document_id: "doc-ct-1",
            organization_id: "org-1",
            slots: &[DocumentAttachmentSlotIntent {
                slot_id: "slot-1".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                content_sha256: hex_lower(&sha256_bytes(plaintext)),
                max_encrypted_bytes: None,
            }],
            held_slots: &BTreeMap::new(),
            document_authorization: &doc_auth,
            signer_public_keys: &signer_pks,
            container_keks_by_epoch_id: &keks,
            rejected_served_bindings: &mut rejected,
            now_iso: "2026-04-01T00:00:10.000Z",
        },
    )
    .unwrap_err();
    assert!(
        matches!(err, SyncError::Crypto(ref m) if m.contains("ciphertextHash")),
        "expected ciphertextHash refusal, got {err:?}"
    );
    assert!(
        store
            .read_blob(&format!("blob-{blob_id}"))
            .unwrap()
            .is_none()
    );
}

#[test]
fn removed_slot_detach_skips_already_refused_slot_without_reposting() {
    let mut rng = TestRng(0x85);
    let fx = AttachmentTestFixture::new(&mut rng);
    let clock = FixedClock(1_765_000_000_000);
    let doc_mh = "a".repeat(64);
    let mut http = ScriptedHttp::new(vec![json_resp(
        200,
        &json!([{
            "bindingId": "bind-refused-1",
            "blobId": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            "slotId": "slot-refused",
            "previousBindingId": Value::Null,
            "documentManifestHash": doc_mh,
            "bindingEvent": {},
            "writeHeader": {},
            "blobKekTargets": { "blobKeyTargetHash": "1".repeat(64), "targets": [] },
            "writeAuthorization": { "blobKeyTargetHash": "1".repeat(64) },
            "contentKeyBundle": { "contentKeyEpoch": 1, "targets": [] },
        }]),
    )]);
    let mut client = authed_client(&mut http, &clock);
    let mut states = BTreeMap::new();
    states.insert(
        "slot-refused".to_owned(),
        RemovedSlotDetachState::Refused {
            binding_id: "bind-refused-1".to_owned(),
            version_vector: "vv-10".to_owned(),
        },
    );
    let report = reconcile_removed_attachment_slots(
        &mut client,
        &mut rng,
        "doc-det-skip",
        "vv-10",
        None,
        &mut states,
        &fx.signer(),
        fx.access(&doc_mh, &"b".repeat(64)),
        "2026-04-01T00:00:20.000Z",
        |_c| unreachable!(),
    )
    .unwrap();
    assert_eq!(report.settled_slot_ids.len(), 0);
    assert_eq!(report.document_changed_slot_ids.len(), 0);
    assert_eq!(http.seen.len(), 1);
    assert!(matches!(
        states.get("slot-refused"),
        Some(RemovedSlotDetachState::Refused { binding_id, version_vector })
            if binding_id == "bind-refused-1" && version_vector == "vv-10"
    ));
}
