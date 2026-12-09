#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpResponse};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, StagedAttachmentUpload, StagedMultipartUpload,
    list_attachment_blob_projections, list_pending_attachments, upsert_pending_attachment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::attachments::{
    AttachmentUploadInput, AttachmentUploadOutcome, VerifiedDocumentBindVersion,
    upload_and_bind_document_attachment,
};
use crate::sync::hex_lower;
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{
    AttachmentTestFixture, FixedClock, TempTestDir, TestRng, make_bind_ack_from_request,
    open_chacha_db,
};

fn empty_resp(status: u16, headers: Vec<HttpHeader>) -> HttpResponse {
    HttpResponse {
        status,
        headers,
        body: Vec::new(),
    }
}

fn make_pending(
    local_id: &str,
    slot_id: &str,
    key: &str,
    payload: &[u8],
    upload: Option<StagedAttachmentUpload>,
) -> PendingAttachmentRecord {
    PendingAttachmentRecord {
        local_id: local_id.to_owned(),
        slot_id: slot_id.to_owned(),
        name: "file.txt".to_owned(),
        mime_type: Some("text/plain".to_owned()),
        storage_key: key.to_owned(),
        byte_length: i64::try_from(payload.len()).unwrap(),
        content_sha256: hex_lower(&sha256_bytes(payload)),
        created_at: "2026-04-01T00:00:00.000Z".to_owned(),
        requeued: false,
        upload,
    }
}

struct UploadStaleHttp {
    bind_calls: u32,
    stage_puts: u32,
    stage_inits: u32,
}

impl tearleads_client::ports::HttpPort for UploadStaleHttp {
    fn send(
        &mut self,
        req: &tearleads_client::ports::HttpRequest,
    ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
        if req.method == HttpMethod::Post && req.url.ends_with("/blobs/stages/multipart") {
            self.stage_inits += 1;
            let p: Value = serde_json::from_slice(&req.body).unwrap();
            let fp0 = &p["firstParts"][0];
            return Ok(json_resp(
                201,
                &json!({
                    "stageId": "stage-r2-1",
                    "uploadId": "upload-r2-1",
                    "organizationId": p["organizationId"],
                    "byteLength": p["byteLength"],
                    "sha256": p["sha256"],
                    "expiresAt": "2026-04-02T00:00:00.000Z",
                    "uploadedParts": [],
                    "partUploads": [{
                        "partNumber": 1,
                        "byteLength": fp0["byteLength"],
                        "contentMd5": fp0["contentMd5"],
                        "source": {
                            "kind": "signed-url",
                            "url": "https://r2-signed.example/upload-part-1?sig=abc",
                            "expiresAt": "2026-04-01T01:00:00.000Z",
                        },
                    }],
                }),
            ));
        }
        if req.method == HttpMethod::Put && req.url.starts_with("https://r2-signed.example/") {
            self.stage_puts += 1;
            assert!(
                !req.headers
                    .iter()
                    .any(|h| h.name.eq_ignore_ascii_case("authorization")),
                "Bearer token leaked to signed object-store URL!"
            );
            assert!(
                req.headers
                    .iter()
                    .any(|h| h.name.eq_ignore_ascii_case("content-md5"))
            );
            return Ok(empty_resp(
                200,
                vec![HttpHeader {
                    name: "ETag".to_owned(),
                    value: "\"etag-part-1\"".to_owned(),
                }],
            ));
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            self.bind_calls += 1;
            let parsed: Value = serde_json::from_slice(&req.body).unwrap();
            if self.bind_calls == 1 {
                assert!(parsed.get("documentSync").is_some());
                return Ok(json_resp(
                    409,
                    &json!({ "code": "attachment_access_state_stale", "error": "stale" }),
                ));
            }
            assert!(parsed.get("documentSync").is_none());
            let blob_id = req
                .url
                .split("/blobs/")
                .nth(1)
                .unwrap()
                .split('/')
                .next()
                .unwrap();
            return Ok(json_resp(
                201,
                &make_bind_ack_from_request(&parsed, blob_id),
            ));
        }
        panic!("unexpected HTTP request: {:?} {}", req.method, req.url);
    }
}

#[test]
fn resumable_multipart_upload_and_409_access_stale_reuses_stage_without_reupload() {
    let dir = TempTestDir::new("att-upload-stale");
    let mut db = open_chacha_db(&dir, "att.db", 0x42);
    let mut rng = TestRng(0x11);
    let fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);
    let payload = b"resumable attachment bytes for 409 stage reuse test";
    let mut store = MemoryBlobStore::new();
    store.write_blob("blob/local-1", payload).unwrap();
    let mut pending = make_pending("loc-1", "slot-1", "blob/local-1", payload, None);
    pending.byte_length = 1; // Deliberately stale metadata; projection must record actual plaintext len.
    upsert_pending_attachment(&mut db, &pending).unwrap();

    let mut http = UploadStaleHttp {
        bind_calls: 0,
        stage_puts: 0,
        stage_inits: 0,
    };
    let mut client =
        crate::sync::http::SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock)
            .unwrap();
    client
        .set_session(crate::sync::http::SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-secret".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();

    let access_v1 = fx.access(&"1".repeat(64), &"a".repeat(64));
    let access_v2 = fx.access(&"2".repeat(64), &"b".repeat(64));
    let outcome = upload_and_bind_document_attachment(
        &mut db,
        &mut client,
        &mut store,
        &crypto,
        &mut rng,
        AttachmentUploadInput {
            pending,
            document_id: "doc-1",
            expected_binding_id: None,
            initial_access: access_v1,
            signer: fx.signer(),
            carried_document_sync: Some(json!({ "updates": [] })),
            now_iso: "2026-04-01T00:00:05.000Z",
        },
        |_c| Ok(access_v2.clone()),
        |_c, _force| {
            Ok(Some(VerifiedDocumentBindVersion {
                document_version_vector: "vv-1".to_owned(),
                processed_through_update_id: Some("upd-1".to_owned()),
            }))
        },
    )
    .unwrap();

    let AttachmentUploadOutcome::Bound {
        ack,
        stage_id,
        access_state_refreshes,
        parts_uploaded,
        ..
    } = outcome
    else {
        panic!("expected Bound, got {outcome:?}");
    };
    assert_eq!(stage_id, "stage-r2-1");
    assert_eq!(access_state_refreshes, 1);
    assert_eq!(parts_uploaded, 1);
    assert_eq!(ack.document_manifest_hash, "2".repeat(64));
    assert_eq!(http.stage_inits, 1);
    assert_eq!(http.stage_puts, 1);
    assert_eq!(http.bind_calls, 2);
    assert_eq!(list_pending_attachments(&mut db, "loc-1").unwrap().len(), 0);
    let projections = list_attachment_blob_projections(&mut db, "loc-1").unwrap();
    assert_eq!(projections.len(), 1);
    assert_eq!(
        projections[0].blob_id.as_deref(),
        Some(ack.blob_id.as_str())
    );
    assert_eq!(
        projections[0].byte_length,
        i64::try_from(payload.len()).unwrap()
    );
}

#[test]
#[allow(clippy::too_many_lines)]
fn multipart_resume_skips_completed_parts_handles_500_404_and_abandonment() {
    let dir = TempTestDir::new("att-resume-500");
    let mut db = open_chacha_db(&dir, "att.db", 0x43);
    let mut rng = TestRng(0x22);
    let fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);

    let payload = b"already uploaded blob bytes";
    let plain_sha = hex_lower(&sha256_bytes(payload));
    let mut store = MemoryBlobStore::new();
    store.write_blob("blob/local-2", payload).unwrap();

    let persisted_blob_id = "33333333-3333-4333-8333-333333333333";
    let pending = make_pending(
        "loc-2",
        "slot-2",
        "blob/local-2",
        payload,
        Some(StagedAttachmentUpload {
            blob_id: persisted_blob_id.to_owned(),
            content_key: encode_canonical_base64(&[0x77_u8; 32]),
            iv: encode_canonical_base64(&[0x33_u8; 12]),
            content_key_epoch: 1,
            plaintext_sha256: plain_sha,
            multipart: Some(StagedMultipartUpload {
                part_size: 5_243_500,
                stage_id: "stage-existing-1".to_owned(),
            }),
        }),
    );
    upsert_pending_attachment(&mut db, &pending).unwrap();

    let make_input = |p: PendingAttachmentRecord| AttachmentUploadInput {
        pending: p,
        document_id: "doc-2",
        expected_binding_id: None,
        initial_access: fx.access(&"1".repeat(64), &"a".repeat(64)),
        signer: fx.signer(),
        carried_document_sync: None,
        now_iso: "2026-04-01T00:00:05.000Z",
    };

    // 1. Transient 500 MUST NOT rotate persisted blobId or stageId.
    let mut http_500 = ScriptedHttp::new(vec![json_resp(
        500,
        &json!({ "error": "temporary r2 outage" }),
    )]);
    let mut client_500 = authed_client(&mut http_500, &clock);
    let err = upload_and_bind_document_attachment(
        &mut db,
        &mut client_500,
        &mut store,
        &crypto,
        &mut rng,
        make_input(pending.clone()),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap_err();
    assert!(matches!(
        err,
        crate::sync::SyncError::HttpStatus { status: 500, .. }
    ));
    let still = &list_pending_attachments(&mut db, "loc-2").unwrap()[0];
    assert_eq!(still.upload.as_ref().unwrap().blob_id, persisted_blob_id);
    assert_eq!(
        still
            .upload
            .as_ref()
            .unwrap()
            .multipart
            .as_ref()
            .map(|m| m.stage_id.as_str()),
        Some("stage-existing-1")
    );

    // 2. Resumed completed stage uploads 0 parts; 409 attachment_document_changed + None abandons.
    let plan = crate::sync::attachments::prepare_blob_encryption(
        &crypto,
        "org-1",
        persisted_blob_id,
        1,
        &[0x77_u8; 32],
        &[0x33_u8; 12],
        &crate::blobs::SliceBlobSource(payload),
    )
    .unwrap();
    let mut http_res = ScriptedHttp::new(vec![
        json_resp(
            200,
            &json!({
                "stageId": "stage-existing-1",
                "uploadId": "up-1",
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
        ),
        json_resp(
            409,
            &json!({ "code": "attachment_document_changed", "error": "doc changed" }),
        ),
    ]);
    let mut client_res = authed_client(&mut http_res, &clock);
    let mut ver_calls = 0_u32;
    let abandoned = upload_and_bind_document_attachment(
        &mut db,
        &mut client_res,
        &mut store,
        &crypto,
        &mut rng,
        make_input(pending.clone()),
        |_c| unreachable!(),
        |_c, force| {
            ver_calls += 1;
            Ok((!force).then(|| VerifiedDocumentBindVersion {
                document_version_vector: "vv-1".to_owned(),
                processed_through_update_id: None,
            }))
        },
    )
    .unwrap();
    assert!(matches!(abandoned, AttachmentUploadOutcome::Abandoned));
    assert_eq!(ver_calls, 2);
    assert_eq!(http_res.seen.len(), 2);

    let make_list_entry = |bid: &str, wh: Value, th: &str| {
        json!([{
            "bindingId": bid,
            "blobId": persisted_blob_id,
            "slotId": "slot-2",
            "previousBindingId": Value::Null,
            "documentManifestHash": "1".repeat(64),
            "bindingEvent": {},
            "writeHeader": wh,
            "blobKekTargets": { "blobKeyTargetHash": th, "targets": [] },
            "writeAuthorization": { "blobKeyTargetHash": th },
            "contentKeyBundle": { "contentKeyEpoch": 1, "targets": [] },
        }])
    };

    // 3a. Lying server serving an unverified writeHeader on 404 MUST be refused (pending kept!).
    let mut http_lie = ScriptedHttp::new(vec![
        json_resp(
            404,
            &json!({ "code": "multipart_blob_stage_not_found", "error": "gone" }),
        ),
        json_resp(
            200,
            &make_list_entry("bind-forged-1", json!({}), &"a".repeat(64)),
        ),
    ]);
    let mut client_lie = authed_client(&mut http_lie, &clock);
    assert!(
        upload_and_bind_document_attachment(
            &mut db,
            &mut client_lie,
            &mut store,
            &crypto,
            &mut rng,
            make_input(pending.clone()),
            |_c| unreachable!(),
            |_c, _| unreachable!(),
        )
        .is_err()
    );
    assert_eq!(list_pending_attachments(&mut db, "loc-2").unwrap().len(), 1);

    // 3b. Verified self-authored writeHeader on 404 adopts the binding atomically (no loop!).
    let adopted_hdr = crate::sync::attachments::sign_blob_attachment_write_header(
        &mut rng,
        &fx.signer(),
        &crate::sync::attachments::BlobWriteHeaderSignInput {
            organization_id: "org-1",
            blob_id: persisted_blob_id,
            blob_access_manifest_hash: &"a".repeat(64),
            content_key_epoch: 1,
            target_hash: &"b".repeat(64),
            nonce_domain_hash: &plan.nonce_domain_hash,
            metadata_hash: &plan.metadata_hash,
            encrypted_sha256: &plan.encrypted_sha256,
            authorizing_container_manifest_hashes: &["c".repeat(64)],
            signed_at: "2026-04-01T00:00:00.000Z",
        },
    )
    .unwrap();
    let mut http_adopt = ScriptedHttp::new(vec![
        json_resp(
            404,
            &json!({ "code": "multipart_blob_stage_not_found", "error": "promoted" }),
        ),
        json_resp(
            200,
            &make_list_entry("bind-adopted-1", adopted_hdr.header_json, &"b".repeat(64)),
        ),
    ]);
    let mut client_adopt = authed_client(&mut http_adopt, &clock);
    let adopted = upload_and_bind_document_attachment(
        &mut db,
        &mut client_adopt,
        &mut store,
        &crypto,
        &mut rng,
        make_input(pending.clone()),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap();
    assert!(matches!(
        adopted,
        AttachmentUploadOutcome::AlreadyBound { ref binding_id, ref blob_id }
            if binding_id == "bind-adopted-1" && blob_id == persisted_blob_id
    ));
    assert_eq!(list_pending_attachments(&mut db, "loc-2").unwrap().len(), 0);
    let adopted_proj = list_attachment_blob_projections(&mut db, "loc-2").unwrap();
    assert_eq!(adopted_proj.len(), 1);
    assert_eq!(adopted_proj[0].blob_id.as_deref(), Some(persisted_blob_id));

    // Re-seed pending row to verify 404 WITHOUT active binding rotates identity instead.
    upsert_pending_attachment(&mut db, &pending).unwrap();
    let mut http_404 = ScriptedHttp::new(vec![
        json_resp(
            404,
            &json!({ "code": "multipart_blob_stage_not_found", "error": "stage expired" }),
        ),
        json_resp(200, &json!([])),
    ]);
    let mut client_404 = authed_client(&mut http_404, &clock);
    let rec = upload_and_bind_document_attachment(
        &mut db,
        &mut client_404,
        &mut store,
        &crypto,
        &mut rng,
        make_input(pending),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap();
    assert!(matches!(
        rec,
        AttachmentUploadOutcome::StageUnavailableRecovered
    ));
    let rotated = &list_pending_attachments(&mut db, "loc-2").unwrap()[0];
    assert_ne!(rotated.upload.as_ref().unwrap().blob_id, persisted_blob_id);
    assert!(rotated.upload.as_ref().unwrap().multipart.is_none());
}
