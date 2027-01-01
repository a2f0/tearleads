#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, commit_bound_attachment_projection,
    list_attachment_blob_projections, list_pending_attachments, upsert_pending_attachment,
};
use tearleads_client::subsystems::documents::RemovedSlotDetachState;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_sqlite::NativeSqliteConnection;

use super::sync_attachments_hydrate_detach_tests::{
    HydrateSlotRequest, HydrateTestContext, run_hydrate_slot, test_detach_input,
};
use super::sync_attachments_upload_tests::{
    ATTACH_CLOCK_MS, AttachmentTestEnv, default_upload_input, prepare_test_blob_plan,
    single_stub_attachment_list, stub_binding_entry,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::{BlobStorePort, PureRustBulkCrypto, SliceBlobSource};
use crate::sync::SyncError;
use crate::sync::attachments::{
    AttachmentUploadPorts, BlobWriteHeaderSignInput, prepare_blob_encryption,
    reconcile_removed_attachment_slots, sign_blob_attachment_write_header,
    upload_and_bind_document_attachment,
};
use crate::sync::hex_lower;
use crate::test_support::{
    AttachmentBindingIds, AttachmentTestFixture, FixedClock, TempTestDir, TestRng,
    build_signed_attachment_summary_json, open_chacha_db, raw_resp, staged_pending_attachment,
};

fn run_adoption_refusal(
    env: &mut AttachmentTestEnv,
    pending: PendingAttachmentRecord,
    blob_id: &str,
    write_header: &Value,
    target_hash: &str,
) -> SyncError {
    let gone = json!({ "code": "multipart_blob_stage_not_found", "error": "gone" });
    let list_body = json!({
        "attachments": [stub_binding_entry(
            "bind-sec-1",
            blob_id,
            "slot-sec",
            &"1".repeat(64),
            write_header,
            target_hash,
        )]
    });
    let mut http = ScriptedHttp::new(vec![json_resp(404, &gone), json_resp(200, &list_body)]);
    let mut client = authed_client(&mut http, &env.clock);
    let err = upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(
            &mut env.db,
            &mut client,
            &mut env.store,
            &PureRustBulkCrypto,
            &mut env.rng,
        ),
        default_upload_input(pending, "doc-sec", &env.fx),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap_err();
    assert_eq!(
        list_pending_attachments(&mut env.db, "loc-sec")
            .unwrap()
            .len(),
        1
    );
    err
}

#[test]
fn already_bound_adoption_rejects_wrong_signer_and_corrupted_ml_dsa87_signature() {
    let mut env = AttachmentTestEnv::new("att-adopt-forgery", 0x51, 0x81);
    let attacker_fx = AttachmentTestFixture::new(&mut env.rng);
    let payload = b"self-authored attachment payload bytes";
    let blob_id = "88888888-8888-4888-8888-888888888888";
    let pending = env.stage_pending(
        ("loc-sec", "slot-sec", "blob/sec-1"),
        payload,
        (blob_id, "stage-gone-1"),
    );

    let plan = prepare_test_blob_plan(blob_id, payload);
    let target_hash = "b".repeat(64);
    let sign_in = BlobWriteHeaderSignInput {
        organization_id: "org-1",
        blob_id,
        blob_access_manifest_hash: &"a".repeat(64),
        content_key_epoch: 1,
        target_hash: &target_hash,
        nonce_domain_hash: &plan.nonce_domain_hash,
        metadata_hash: &plan.metadata_hash,
        encrypted_sha256: &plan.encrypted_sha256,
        authorizing_container_manifest_hashes: &["c".repeat(64)],
        signed_at: "2026-04-01T00:00:00.000Z",
    };

    // 1. Validly signed by a DIFFERENT ML-DSA-87 keypair -> MUST reject on fingerprint!
    let wrong_signer_hdr =
        sign_blob_attachment_write_header(&mut env.rng, &attacker_fx.signer(), &sign_in).unwrap();
    let err_wrong = run_adoption_refusal(
        &mut env,
        pending.clone(),
        blob_id,
        &wrong_signer_hdr.header_json,
        &target_hash,
    );
    assert!(matches!(err_wrong, SyncError::Keying(_)));

    // 2. Owner's own writerKeyFingerprint + matching hashes, 1 bit flipped in ML-DSA-87 signature!
    let mut forged_hdr =
        sign_blob_attachment_write_header(&mut env.rng, &env.fx.signer(), &sign_in).unwrap();
    let orig_sig_b64 = forged_hdr.header_json["signature"].as_str().unwrap();
    let mut sig_bytes = decode_canonical_base64(orig_sig_b64).unwrap();
    sig_bytes[0] ^= 0x01;
    forged_hdr.header_json["signature"] = Value::String(encode_canonical_base64(&sig_bytes));
    let err_sig = run_adoption_refusal(
        &mut env,
        pending.clone(),
        blob_id,
        &forged_hdr.header_json,
        &target_hash,
    );
    assert!(
        matches!(err_sig, SyncError::Crypto(ref msg) if msg.contains("ML-DSA-87 signature invalid")),
        "expected ML-DSA-87 signature refusal, got {err_sig:?}"
    );

    // 3. Valid self-signed writeHeader paired with missing/forged bindingEvent MUST be rejected!
    let valid_owner_hdr =
        sign_blob_attachment_write_header(&mut env.rng, &env.fx.signer(), &sign_in).unwrap();
    let err_ev = run_adoption_refusal(
        &mut env,
        pending,
        blob_id,
        &valid_owner_hdr.header_json,
        &target_hash,
    );
    assert!(
        matches!(err_ev, SyncError::Crypto(ref msg) if msg.contains("bindingEvent")),
        "expected bindingEvent refusal, got {err_ev:?}"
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

    let race_record = |slot_id: &str, blob_id: &str, storage_key: &str, updated_at: &str| {
        AttachmentBlobProjectionRecord {
            local_id: "loc-race".to_owned(),
            slot_id: slot_id.to_owned(),
            blob_id: Some(blob_id.to_owned()),
            storage_key: storage_key.to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: i64::try_from(payload.len()).unwrap(),
            content_sha256: shared_sha.clone(),
            updated_at: updated_at.to_owned(),
            detached_at: None,
        }
    };

    // 1. Same content_sha256, different upload_blob_id AND storage_key -> MUST NOT delete or clobber!
    assert!(
        !commit_bound_attachment_projection(
            &mut db,
            &race_record(
                "slot-race",
                "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                "blob/old-copy",
                "2026-04-01T00:00:10.000Z",
            ),
        )
        .unwrap()
    );

    // 2. Unstaged newer pending row (upload = None) with same hash but different storage_key -> MUST preserve!
    let mut unstaged_newer = newer.clone();
    unstaged_newer.upload = None;
    upsert_pending_attachment(&mut db, &unstaged_newer).unwrap();
    assert!(
        !commit_bound_attachment_projection(
            &mut db,
            &race_record(
                "slot-race",
                "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                "blob/old-copy",
                "2026-04-01T00:00:11.000Z",
            ),
        )
        .unwrap()
    );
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
    assert!(
        !commit_bound_attachment_projection(
            &mut db,
            &race_record(
                "slot-removed",
                "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                "blob/removed-copy",
                "2026-04-01T00:00:12.000Z",
            ),
        )
        .unwrap()
    );
    assert_eq!(
        list_attachment_blob_projections(&mut db, "loc-race")
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn hydrate_rejects_tampered_ciphertext_disagreeing_with_write_header_hash() {
    let mut env = AttachmentTestEnv::new("att-hydrate-ct-mismatch", 0x54, 0x84);
    let blob_id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let (doc_manifest, target_digest, ctr_manifest) =
        ("a".repeat(64), "c".repeat(64), "b".repeat(64));
    let plaintext = b"authentic attachment bytes";
    let plan = prepare_blob_encryption(
        &PureRustBulkCrypto,
        "org-1",
        blob_id,
        1,
        &[0x99_u8; 32],
        &[0x44_u8; 12],
        &SliceBlobSource(plaintext),
    )
    .unwrap();
    let summary_json = build_signed_attachment_summary_json(
        &env.fx,
        &mut env.rng,
        AttachmentBindingIds::new(blob_id, "bind-ct-1", "doc-ct-1", "slot-1"),
        (&doc_manifest, &ctr_manifest),
        (&[0x99_u8; 32], &plan),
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
    let mut client = authed_client(&mut http, &env.clock);
    let hydrate_ctx = HydrateTestContext::new(
        &env.fx,
        "doc-ct-1",
        (&doc_manifest, &target_digest, &ctr_manifest),
    );
    let empty_held = StringMap::new();
    let mut rejected = StringSet::new();

    let err = run_hydrate_slot(
        &mut env.db,
        &mut client,
        &mut env.store,
        &hydrate_ctx,
        HydrateSlotRequest {
            local_id: "loc-ct-1",
            document_id: "doc-ct-1",
            content_sha256: hex_lower(&sha256_bytes(plaintext)),
            held_slots: &empty_held,
            now_iso: "2026-04-01T00:00:10.000Z",
        },
        &mut rejected,
    )
    .unwrap_err();
    assert!(
        matches!(err, SyncError::Crypto(ref m) if m.contains("ciphertextHash")),
        "expected ciphertextHash refusal, got {err:?}"
    );
    assert!(
        env.store
            .read_blob(&format!("blob-{blob_id}"))
            .unwrap()
            .is_none()
    );
}

#[test]
fn removed_slot_detach_refuses_org_change_and_exhausts_access_state_stale() {
    let mut rng = TestRng(0x88);
    let fx = AttachmentTestFixture::new(&mut rng);
    let clock = FixedClock(ATTACH_CLOCK_MS);
    let doc_mh = "a".repeat(64);
    let list_json = single_stub_attachment_list(
        "bind-det-err",
        "12121212-1212-4121-8121-121212121212",
        "slot-err",
        &doc_mh,
    );
    let stale = json!({ "code": "attachment_access_state_stale", "error": "stale" });

    // 1. Organization change across refresh MUST fail closed with SyncError::Crypto.
    let mut http_org = ScriptedHttp::new(vec![json_resp(200, &list_json), json_resp(409, &stale)]);
    let mut client_org = authed_client(&mut http_org, &clock);
    let mut states_org = StringMap::from([("slot-err".to_owned(), RemovedSlotDetachState::Seen)]);
    let mut wrong_org_access = fx.access(&"2".repeat(64), &"c".repeat(64));
    wrong_org_access.organization_id = "org-hijacked".to_owned();
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    let signer = fx.signer();
    let err_org = reconcile_removed_attachment_slots(
        &mut db,
        &mut client_org,
        &mut rng,
        test_detach_input(
            "doc-det-org",
            "vv-1",
            &signer,
            fx.access(&doc_mh, &"b".repeat(64)),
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
    let mut states_ex = StringMap::from([("slot-err".to_owned(), RemovedSlotDetachState::Seen)]);
    let next_acc = fx.access(&"3".repeat(64), &"d".repeat(64));
    let err_ex = reconcile_removed_attachment_slots(
        &mut db,
        &mut client_ex,
        &mut rng,
        test_detach_input(
            "doc-det-ex",
            "vv-1",
            &signer,
            fx.access(&doc_mh, &"b".repeat(64)),
        ),
        &mut states_ex,
        |_c| Ok(next_acc.clone()),
    )
    .unwrap_err();
    assert!(matches!(err_ex, SyncError::HttpStatus(http) if http.status == 409));
}
