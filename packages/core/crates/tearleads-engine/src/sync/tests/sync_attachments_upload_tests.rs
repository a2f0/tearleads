#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, StagedAttachmentUpload, StagedMultipartUpload,
    list_attachment_blob_projections, list_pending_attachments, upsert_pending_attachment,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;

use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::sync::attachments::{
    AttachmentUploadInput, AttachmentUploadOutcome, AttachmentUploadPorts, BlobEncryptionPlan,
    VerifiedDocumentBindVersion, prepare_blob_encryption, upload_and_bind_document_attachment,
};
use crate::sync::hex_lower;
use crate::test_support::{
    AttachmentBindingIds, AttachmentTestFixture, FixedClock, TempTestDir, TestRng,
    build_signed_attachment_summary_json, make_bind_ack_from_request, open_chacha_db,
    staged_pending_attachment,
};

pub(crate) const ATTACH_CLOCK_MS: u64 = 1_765_000_000_000;
pub(crate) const ATTACH_NOW_ISO: &str = "2026-04-01T00:00:05.000Z";

pub(crate) struct AttachmentTestEnv {
    pub(crate) db: NativeSqliteConnection,
    pub(crate) rng: TestRng,
    pub(crate) fx: AttachmentTestFixture,
    pub(crate) store: MemoryBlobStore,
    pub(crate) clock: FixedClock,
    // Keep last so `db` drops and closes SQLite before `TempTestDir` cleans up.
    _dir: TempTestDir,
}

impl AttachmentTestEnv {
    pub(crate) fn new(dir_prefix: &str, db_seed: u8, rng_seed: u8) -> Self {
        let dir = TempTestDir::new(dir_prefix);
        let db = open_chacha_db(&dir, "att.db", db_seed);
        let mut rng = TestRng(rng_seed);
        let fx = AttachmentTestFixture::new(&mut rng);
        Self {
            db,
            rng,
            fx,
            store: MemoryBlobStore::new(),
            clock: FixedClock(ATTACH_CLOCK_MS),
            _dir: dir,
        }
    }

    pub(crate) fn stage_pending(
        &mut self,
        (local_id, slot_id, key): (&str, &str, &str),
        payload: &[u8],
        (blob_id, stage_id): (&str, &str),
    ) -> PendingAttachmentRecord {
        self.store.write_blob(key, payload).unwrap();
        let pending = staged_pending_attachment(local_id, slot_id, key, payload, blob_id, stage_id);
        upsert_pending_attachment(&mut self.db, &pending).unwrap();
        pending
    }
}

pub(crate) fn default_upload_input<'a>(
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
        now_iso: ATTACH_NOW_ISO,
    }
}

pub(crate) fn completed_stage_json(
    stage_id: &str,
    upload_id: &str,
    byte_length: u64,
    sha256: &str,
) -> Value {
    json!({
        "stageId": stage_id,
        "uploadId": upload_id,
        "organizationId": "org-1",
        "byteLength": byte_length,
        "sha256": sha256,
        "completed": true,
        "expiresAt": "2026-04-02T00:00:00.000Z",
        "uploadedParts": [{
            "partNumber": 1,
            "byteLength": byte_length,
            "etag": "\"etag-1\"",
        }],
    })
}

pub(crate) fn multipart_init_stage_json(
    stage_id: &str,
    upload_id: &str,
    req_body: &Value,
    signed_url: &str,
    url_expires_at: &str,
) -> Value {
    let fp0 = &req_body["firstParts"][0];
    json!({
        "stageId": stage_id,
        "uploadId": upload_id,
        "organizationId": req_body["organizationId"],
        "byteLength": req_body["byteLength"],
        "sha256": req_body["sha256"],
        "expiresAt": "2026-04-02T00:00:00.000Z",
        "uploadedParts": [],
        "partUploads": [{
            "partNumber": 1,
            "byteLength": fp0["byteLength"],
            "contentMd5": fp0["contentMd5"],
            "source": {
                "kind": "signed-url",
                "url": signed_url,
                "expiresAt": url_expires_at,
            },
        }],
    })
}

pub(crate) fn bind_ack_from_http_request(req: &HttpRequest) -> HttpResponse {
    let parsed: Value = serde_json::from_slice(&req.body).unwrap();
    let blob_id = req
        .url
        .split("/blobs/")
        .nth(1)
        .unwrap()
        .split('/')
        .next()
        .unwrap();
    json_resp(201, &make_bind_ack_from_request(&parsed, blob_id))
}

pub(crate) fn stub_binding_entry(
    binding_id: &str,
    blob_id: &str,
    slot_id: &str,
    doc_manifest_hash: &str,
    write_header: &Value,
    target_hash: &str,
) -> Value {
    json!({
        "bindingId": binding_id,
        "blobId": blob_id,
        "slotId": slot_id,
        "previousBindingId": Value::Null,
        "documentManifestHash": doc_manifest_hash,
        "bindingEvent": {},
        "writeHeader": write_header,
        "blobKekTargets": { "blobKeyTargetHash": target_hash, "targets": [] },
        "writeAuthorization": { "blobKeyTargetHash": target_hash },
        "contentKeyBundle": { "contentKeyEpoch": 1, "targets": [] },
    })
}

pub(crate) fn single_stub_attachment_list(
    binding_id: &str,
    blob_id: &str,
    slot_id: &str,
    doc_manifest_hash: &str,
) -> Value {
    json!({
        "attachments": [stub_binding_entry(
            binding_id,
            blob_id,
            slot_id,
            doc_manifest_hash,
            &json!({}),
            &"1".repeat(64),
        )]
    })
}

pub(crate) fn prepare_test_blob_plan(blob_id: &str, payload: &[u8]) -> BlobEncryptionPlan {
    prepare_blob_encryption(
        &PureRustBulkCrypto,
        "org-1",
        blob_id,
        1,
        &[0x77_u8; 32],
        &[0x33_u8; 12],
        &SliceBlobSource(payload),
    )
    .unwrap()
}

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

impl HttpPort for UploadStaleHttp {
    fn send(
        &mut self,
        req: &HttpRequest,
    ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
        if req.method == HttpMethod::Post && req.url.ends_with("/blobs/stages/multipart") {
            self.stage_inits += 1;
            let p: Value = serde_json::from_slice(&req.body).unwrap();
            return Ok(json_resp(
                201,
                &multipart_init_stage_json(
                    "stage-r2-1",
                    "upload-r2-1",
                    &p,
                    "https://r2-signed.example/upload-part-1?sig=abc",
                    "2026-04-01T01:00:00.000Z",
                ),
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
            return Ok(bind_ack_from_http_request(req));
        }
        panic!("unexpected HTTP request: {:?} {}", req.method, req.url);
    }
}

#[test]
fn resumable_multipart_upload_and_409_access_stale_reuses_stage_without_reupload() {
    let mut env = AttachmentTestEnv::new("att-upload-stale", 0x42, 0x11);
    let crypto = PureRustBulkCrypto;
    let payload = b"resumable attachment bytes for 409 stage reuse test";
    env.store.write_blob("blob/local-1", payload).unwrap();
    let mut pending = make_pending("loc-1", "slot-1", "blob/local-1", payload, None);
    pending.byte_length = 1; // Deliberately stale metadata; projection must record actual plaintext len.
    upsert_pending_attachment(&mut env.db, &pending).unwrap();

    let mut http = UploadStaleHttp {
        bind_calls: 0,
        stage_puts: 0,
        stage_inits: 0,
    };
    let mut client = authed_client(&mut http, &env.clock);
    let access_v2 = env.fx.access(&"2".repeat(64), &"b".repeat(64));
    let mut input = default_upload_input(pending, "doc-1", &env.fx);
    input.carried_document_sync = Some(json!({ "updates": [] }));
    let outcome = upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(
            &mut env.db,
            &mut client,
            &mut env.store,
            &crypto,
            &mut env.rng,
        ),
        input,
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
    assert_eq!(
        list_pending_attachments(&mut env.db, "loc-1")
            .unwrap()
            .len(),
        0
    );
    let projections = list_attachment_blob_projections(&mut env.db, "loc-1").unwrap();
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
fn multipart_resume_skips_completed_parts_handles_500_404_and_abandonment() {
    let mut env = AttachmentTestEnv::new("att-resume-500", 0x43, 0x22);
    let crypto = PureRustBulkCrypto;
    let payload = b"already uploaded blob bytes";
    let plain_sha = hex_lower(&sha256_bytes(payload));
    env.store.write_blob("blob/local-2", payload).unwrap();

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
    upsert_pending_attachment(&mut env.db, &pending).unwrap();

    // 1. Transient 500 MUST NOT rotate persisted blobId or stageId.
    let mut http_500 = ScriptedHttp::new(vec![json_resp(
        500,
        &json!({ "error": "temporary r2 outage" }),
    )]);
    let mut client_500 = authed_client(&mut http_500, &env.clock);
    let err = upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(
            &mut env.db,
            &mut client_500,
            &mut env.store,
            &crypto,
            &mut env.rng,
        ),
        default_upload_input(pending.clone(), "doc-2", &env.fx),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap_err();
    assert!(matches!(
        err,
        crate::sync::SyncError::HttpStatus(http) if http.status == 500
    ));
    let still = &list_pending_attachments(&mut env.db, "loc-2").unwrap()[0];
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
    let plan = prepare_test_blob_plan(persisted_blob_id, payload);
    let stage_ok = completed_stage_json(
        "stage-existing-1",
        "up-1",
        plan.encrypted_byte_length,
        &plan.encrypted_sha256,
    );
    let mut http_res = ScriptedHttp::new(vec![
        json_resp(200, &stage_ok),
        json_resp(
            409,
            &json!({ "code": "attachment_document_changed", "error": "doc changed" }),
        ),
    ]);
    let mut client_res = authed_client(&mut http_res, &env.clock);
    let mut ver_calls = 0_u32;
    let abandoned = upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(
            &mut env.db,
            &mut client_res,
            &mut env.store,
            &crypto,
            &mut env.rng,
        ),
        default_upload_input(pending.clone(), "doc-2", &env.fx),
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

    assert_stage_404_adoption_and_rotation(&mut env, &pending, persisted_blob_id, &plan);
}

fn assert_stage_404_adoption_and_rotation(
    env: &mut AttachmentTestEnv,
    pending: &PendingAttachmentRecord,
    persisted_blob_id: &str,
    plan: &BlobEncryptionPlan,
) {
    let crypto = PureRustBulkCrypto;
    let run_404 = |env: &mut AttachmentTestEnv, reason: &str, list_body: &Value| {
        let mut http = ScriptedHttp::new(vec![
            json_resp(
                404,
                &json!({ "code": "multipart_blob_stage_not_found", "error": reason }),
            ),
            json_resp(200, list_body),
        ]);
        let mut client = authed_client(&mut http, &env.clock);
        upload_and_bind_document_attachment(
            AttachmentUploadPorts::new(
                &mut env.db,
                &mut client,
                &mut env.store,
                &crypto,
                &mut env.rng,
            ),
            default_upload_input(pending.clone(), "doc-2", &env.fx),
            |_c| unreachable!(),
            |_c, _| unreachable!(),
        )
    };

    // 3a. Lying server serving an unverified writeHeader on 404 MUST be refused (pending kept!).
    let forged_list = Value::Array(vec![stub_binding_entry(
        "bind-forged-1",
        persisted_blob_id,
        "slot-2",
        &"1".repeat(64),
        &json!({}),
        &"a".repeat(64),
    )]);
    assert!(run_404(env, "gone", &forged_list).is_err());
    assert_eq!(
        list_pending_attachments(&mut env.db, "loc-2")
            .unwrap()
            .len(),
        1
    );

    // 3b. Verified self-authored writeHeader + bindingEvent on 404 adopts atomically (no loop!).
    let adopted_list = build_signed_attachment_summary_json(
        &env.fx,
        &mut env.rng,
        AttachmentBindingIds::new(persisted_blob_id, "bind-adopted-1", "doc-2", "slot-2"),
        (&"1".repeat(64), &"a".repeat(64)),
        (&[0x77_u8; 32], plan),
    );
    let adopted = run_404(env, "promoted", &adopted_list).unwrap();
    assert!(matches!(
        adopted,
        AttachmentUploadOutcome::AlreadyBound { ref binding_id, ref blob_id }
            if binding_id == "bind-adopted-1" && blob_id == persisted_blob_id
    ));
    assert_eq!(
        list_pending_attachments(&mut env.db, "loc-2")
            .unwrap()
            .len(),
        0
    );
    let adopted_proj = list_attachment_blob_projections(&mut env.db, "loc-2").unwrap();
    assert_eq!(adopted_proj.len(), 1);
    assert_eq!(adopted_proj[0].blob_id.as_deref(), Some(persisted_blob_id));

    // Re-seed pending row to verify 404 WITHOUT active binding rotates identity instead.
    upsert_pending_attachment(&mut env.db, pending).unwrap();
    let rec = run_404(env, "stage expired", &json!({ "attachments": [] })).unwrap();
    assert!(matches!(
        rec,
        AttachmentUploadOutcome::StageUnavailableRecovered
    ));
    let rotated = &list_pending_attachments(&mut env.db, "loc-2").unwrap()[0];
    assert_ne!(rotated.upload.as_ref().unwrap().blob_id, persisted_blob_id);
    assert!(rotated.upload.as_ref().unwrap().multipart.is_none());
}
