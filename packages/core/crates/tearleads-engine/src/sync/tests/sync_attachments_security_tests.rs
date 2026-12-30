#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, commit_bound_attachment_projection,
    list_attachment_blob_projections, list_pending_attachments, upsert_pending_attachment,
};
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_core::canonical::StringMap;
use tearleads_core::canonical::StringSet;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentUploadInput, AttachmentUploadPorts, BlobWriteHeaderSignInput, DetachReconcileInput,
    DocumentAttachmentSlotIntent, HydrateAttachmentsInput, hydrate_document_attachments,
    prepare_blob_encryption, reconcile_removed_attachment_slots, sign_blob_attachment_write_header,
    upload_and_bind_document_attachment,
};
use crate::sync::document_sync_wire::{
    DocumentWriteAuthorizationEvidence, WriterKeyIdentity, WriterKeyMap,
};
use crate::sync::hex_lower;
use crate::sync::ids::DocumentId;
use crate::test_support::{
    AttachmentTestFixture, FixedClock, TempTestDir, TestRng, build_signed_attachment_summary_json,
    open_chacha_db, raw_resp, staged_pending_attachment,
};

fn binding_list_entry(blob_id: &str, write_header: &Value, target_hash: &str) -> Value {
    json!({ "attachments": [{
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
    }] })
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
        AttachmentUploadPorts::new(&mut db, &mut client_wrong, &mut store, &crypto, &mut rng),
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
        AttachmentUploadPorts::new(&mut db, &mut client_bad_sig, &mut store, &crypto, &mut rng),
        make_upload_input(pending.clone(), "doc-sec", &owner_fx),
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

    // 3. Valid self-signed writeHeader paired with missing/forged bindingEvent MUST be rejected!
    let valid_owner_hdr =
        sign_blob_attachment_write_header(&mut rng, &owner_fx.signer(), &sign_in).unwrap();
    let mut http_bad_ev = ScriptedHttp::new(vec![
        json_resp(404, &gone),
        json_resp(
            200,
            &binding_list_entry(blob_id, &valid_owner_hdr.header_json, &"b".repeat(64)),
        ),
    ]);
    let mut client_bad_ev = authed_client(&mut http_bad_ev, &clock);
    let err_ev = upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(&mut db, &mut client_bad_ev, &mut store, &crypto, &mut rng),
        make_upload_input(pending, "doc-sec", &owner_fx),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap_err();
    assert!(
        matches!(err_ev, SyncError::Crypto(ref msg) if msg.contains("bindingEvent")),
        "expected bindingEvent refusal, got {err_ev:?}"
    );
    assert_eq!(
        list_pending_attachments(&mut db, "loc-sec").unwrap().len(),
        1
    );
}

#[test]
fn commit_bound_attachment_projection_preserves_concurrently_replaced_pending_row() {
    let dir = TempTestDir::new("att-cond-delete");
    let mut db = open_chacha_db(&dir, "att.db", 0x53);

    let payload = b"shared attachment bytes";
    let shared_sha = hex_lower(&sha256_bytes(payload));
    let newer = staged_pending_attachment(
        "loc-race",
        "slot-race",
        "blob/new-copy",
        payload,
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "stage-new",
    );
    upsert_pending_attachment(&mut db, &newer).unwrap();

    // 1. Same content_sha256, different upload_blob_id AND storage_key -> MUST NOT delete or clobber!
    let promoted_same_hash_diff_blob = commit_bound_attachment_projection(
        &mut db,
        &AttachmentBlobProjectionRecord {
            local_id: "loc-race".to_owned(),
            slot_id: "slot-race".to_owned(),
            blob_id: Some("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".to_owned()),
            storage_key: "blob/old-copy".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: i64::try_from(payload.len()).unwrap(),
            content_sha256: shared_sha.clone(),
            updated_at: "2026-04-01T00:00:10.000Z".to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    assert!(!promoted_same_hash_diff_blob);

    // 2. Unstaged newer pending row (upload = None) with same hash but different storage_key -> MUST preserve!
    let mut unstaged_newer = newer.clone();
    unstaged_newer.upload = None;
    upsert_pending_attachment(&mut db, &unstaged_newer).unwrap();
    let promoted_diff_key = commit_bound_attachment_projection(
        &mut db,
        &AttachmentBlobProjectionRecord {
            local_id: "loc-race".to_owned(),
            slot_id: "slot-race".to_owned(),
            blob_id: Some("cccccccc-cccc-4ccc-8ccc-cccccccccccc".to_owned()),
            storage_key: "blob/old-copy".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: i64::try_from(payload.len()).unwrap(),
            content_sha256: shared_sha.clone(),
            updated_at: "2026-04-01T00:00:11.000Z".to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    assert!(!promoted_diff_key);
    let remaining = list_pending_attachments(&mut db, "loc-race").unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].storage_key, "blob/new-copy");
    assert_eq!(
        list_attachment_blob_projections(&mut db, "loc-race")
            .unwrap()
            .len(),
        0
    );

    // 3. Absent pending row (slot removed while upload in flight) -> MUST NOT resurrect projection!
    let promoted_absent = commit_bound_attachment_projection(
        &mut db,
        &AttachmentBlobProjectionRecord {
            local_id: "loc-race".to_owned(),
            slot_id: "slot-removed".to_owned(),
            blob_id: Some("dddddddd-dddd-4ddd-8ddd-dddddddddddd".to_owned()),
            storage_key: "blob/removed-copy".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: i64::try_from(payload.len()).unwrap(),
            content_sha256: shared_sha,
            updated_at: "2026-04-01T00:00:12.000Z".to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    assert!(!promoted_absent);
    assert_eq!(
        list_attachment_blob_projections(&mut db, "loc-race")
            .unwrap()
            .len(),
        0
    );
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
    let mut signer_pks = WriterKeyMap::new();
    signer_pks.insert(
        WriterKeyIdentity {
            writer_user_id: "user-test".to_owned(),
            writer_device_id: "dev-test".to_owned(),
            writer_key_fingerprint: fx.dsa_fp.clone(),
        },
        fx.dsa_pk.clone(),
    );
    let mut keks = StringMap::new();
    keks.insert("cke-1".to_owned(), Zeroizing::new(fx.container_kek));
    let mut store = MemoryBlobStore::new();
    let mut rejected = StringSet::new();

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
            held_slots: &StringMap::new(),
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
fn removed_slot_detach_refuses_org_change_and_exhausts_access_state_stale() {
    let mut rng = TestRng(0x88);
    let fx = AttachmentTestFixture::new(&mut rng);
    let clock = FixedClock(1_765_000_000_000);
    let doc_mh = "a".repeat(64);
    let list_json = json!({ "attachments": [{
        "bindingId": "bind-det-err",
        "blobId": "12121212-1212-4121-8121-121212121212",
        "slotId": "slot-err",
        "previousBindingId": Value::Null,
        "documentManifestHash": doc_mh,
        "bindingEvent": {},
        "writeHeader": {},
        "blobKekTargets": { "blobKeyTargetHash": "1".repeat(64), "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": "1".repeat(64) },
        "contentKeyBundle": { "contentKeyEpoch": 1, "targets": [] },
    }] });
    let stale = json!({ "code": "attachment_access_state_stale", "error": "stale" });

    // 1. Organization change across refresh MUST fail closed with SyncError::Crypto.
    let mut http_org = ScriptedHttp::new(vec![json_resp(200, &list_json), json_resp(409, &stale)]);
    let mut client_org = authed_client(&mut http_org, &clock);
    let mut states_org = tearleads_core::canonical::StringMap::from([(
        "slot-err".to_owned(),
        RemovedSlotDetachState::Seen,
    )]);
    let mut wrong_org_access = fx.access(&"2".repeat(64), &"c".repeat(64));
    wrong_org_access.organization_id = "org-hijacked".to_owned();
    let mut db = tearleads_sqlite::NativeSqliteConnection::open_memory().unwrap();
    let signer = fx.signer();
    let err_org = reconcile_removed_attachment_slots(
        &mut db,
        &mut client_org,
        &mut rng,
        DetachReconcileInput::new(
            DocumentId::new("doc-det-org"),
            "vv-1",
            None,
            &signer,
            fx.access(&doc_mh, &"b".repeat(64)),
            "2026-04-01T00:00:20.000Z",
        ),
        &mut states_org,
        |_c| Ok(wrong_org_access.clone()),
    )
    .unwrap_err();
    assert!(matches!(err_org, SyncError::Crypto(_)));
    assert_eq!(
        states_org.get("slot-err"),
        Some(&RemovedSlotDetachState::Seen)
    );

    // 2. Exhausting MAX_ACCESS_STATE_REFRESHES (4 consecutive 409s) returns HttpStatus(409).
    let mut http_ex = ScriptedHttp::new(vec![
        json_resp(200, &list_json),
        json_resp(409, &stale),
        json_resp(409, &stale),
        json_resp(409, &stale),
        json_resp(409, &stale),
    ]);
    let mut client_ex = authed_client(&mut http_ex, &clock);
    let mut states_ex = tearleads_core::canonical::StringMap::from([(
        "slot-err".to_owned(),
        RemovedSlotDetachState::Seen,
    )]);
    let next_acc = fx.access(&"3".repeat(64), &"d".repeat(64));
    let err_ex = reconcile_removed_attachment_slots(
        &mut db,
        &mut client_ex,
        &mut rng,
        DetachReconcileInput::new(
            DocumentId::new("doc-det-ex"),
            "vv-1",
            None,
            &signer,
            fx.access(&doc_mh, &"b".repeat(64)),
            "2026-04-01T00:00:20.000Z",
        ),
        &mut states_ex,
        |_c| Ok(next_acc.clone()),
    )
    .unwrap_err();
    assert!(matches!(err_ex, SyncError::HttpStatus(http) if http.status == 409));
}
