#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpResponse};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, delete_pending_attachment, list_attachment_blob_projections,
    list_pending_attachments, upsert_pending_attachment,
};

use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto, SliceBlobSource};
use crate::sync::attachments::{
    AttachmentUploadInput, AttachmentUploadOutcome, VerifiedDocumentBindVersion,
    prepare_blob_encryption, upload_and_bind_document_attachment,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{
    AttachmentTestFixture, FixedClock, TempTestDir, TestRng, make_bind_ack_from_request,
    open_chacha_db, staged_pending_attachment,
};

fn upload_input<'a>(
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
        upload_input(pending, "doc-ex", &fx),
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
#[allow(clippy::too_many_lines)]
fn expired_initial_part_grant_falls_back_to_fresh_grant_request() {
    struct ExpiredGrantHttp(u32);
    impl tearleads_client::ports::HttpPort for ExpiredGrantHttp {
        fn send(
            &mut self,
            req: &tearleads_client::ports::HttpRequest,
        ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
            if req.method == HttpMethod::Post && req.url.ends_with("/blobs/stages/multipart") {
                let p: Value = serde_json::from_slice(&req.body).unwrap();
                let fp0 = &p["firstParts"][0];
                return Ok(json_resp(
                    201,
                    &json!({
                        "stageId": "stage-exp-1",
                        "uploadId": "up-exp-1",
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
                                "url": "https://r2-expired.example/part-1",
                                "expiresAt": "2025-01-01T00:00:00.000Z",
                            },
                        }],
                    }),
                ));
            }
            if req.method == HttpMethod::Post && req.url.ends_with("/parts/1/upload") {
                self.0 += 1;
                let p: Value = serde_json::from_slice(&req.body).unwrap();
                return Ok(json_resp(
                    200,
                    &json!({
                        "stageId": "stage-exp-1",
                        "uploadId": "up-exp-1",
                        "partNumber": 1,
                        "byteLength": p["byteLength"],
                        "contentMd5": p["contentMd5"],
                        "source": {
                            "kind": "signed-url",
                            "url": "https://r2-fresh.example/part-1",
                            "expiresAt": "2026-04-01T01:00:00.000Z",
                        },
                    }),
                ));
            }
            if req.method == HttpMethod::Put && req.url.starts_with("https://r2-fresh.example/") {
                return Ok(HttpResponse {
                    status: 200,
                    headers: vec![HttpHeader {
                        name: "ETag".to_owned(),
                        value: "\"etag-fresh\"".to_owned(),
                    }],
                    body: Vec::new(),
                });
            }
            if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
                let parsed: Value = serde_json::from_slice(&req.body).unwrap();
                let bid = req
                    .url
                    .split("/blobs/")
                    .nth(1)
                    .unwrap()
                    .split('/')
                    .next()
                    .unwrap();
                return Ok(json_resp(201, &make_bind_ack_from_request(&parsed, bid)));
            }
            panic!("unexpected request: {:?} {}", req.method, req.url);
        }
    }

    let dir = TempTestDir::new("att-expired-grant");
    let mut db = open_chacha_db(&dir, "att.db", 0x55);
    let mut rng = TestRng(0x86);
    let fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);
    let payload = b"fresh grant fallback bytes";
    let mut store = MemoryBlobStore::new();
    store.write_blob("blob/exp-1", payload).unwrap();
    let mut pending = staged_pending_attachment("loc-e", "slot-e", "blob/exp-1", payload, "x", "s");
    pending.upload = None;
    upsert_pending_attachment(&mut db, &pending).unwrap();

    let mut http = ExpiredGrantHttp(0);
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
    let out = upload_and_bind_document_attachment(
        &mut db,
        &mut client,
        &mut store,
        &crypto,
        &mut rng,
        upload_input(pending, "doc-exp", &fx),
        |_c| unreachable!(),
        |_c, _| {
            Ok(Some(VerifiedDocumentBindVersion {
                document_version_vector: "vv-1".to_owned(),
                processed_through_update_id: None,
            }))
        },
    )
    .unwrap();
    assert!(matches!(out, AttachmentUploadOutcome::Bound { .. }));
    assert_eq!(http.0, 1);
}

#[test]
#[allow(clippy::too_many_lines)]
fn upload_supports_expected_binding_id_replacement_and_reports_superseded_local_slot() {
    struct ReplaceBindHttp {
        plan_len: u64,
        plan_sha: String,
    }
    impl tearleads_client::ports::HttpPort for ReplaceBindHttp {
        fn send(
            &mut self,
            req: &tearleads_client::ports::HttpRequest,
        ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
            if req.method == HttpMethod::Get && req.url.contains("/blobs/stages/multipart/") {
                return Ok(json_resp(
                    200,
                    &json!({
                        "stageId": "stage-rep-1",
                        "uploadId": "up-rep-1",
                        "organizationId": "org-1",
                        "byteLength": self.plan_len,
                        "sha256": self.plan_sha,
                        "completed": true,
                        "expiresAt": "2026-04-02T00:00:00.000Z",
                        "uploadedParts": [{
                            "partNumber": 1,
                            "byteLength": self.plan_len,
                            "etag": "\"etag-1\"",
                        }],
                    }),
                ));
            }
            if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
                let parsed: Value = serde_json::from_slice(&req.body).unwrap();
                let bid = req
                    .url
                    .split("/blobs/")
                    .nth(1)
                    .unwrap()
                    .split('/')
                    .next()
                    .unwrap();
                return Ok(json_resp(201, &make_bind_ack_from_request(&parsed, bid)));
            }
            panic!("unexpected request: {:?} {}", req.method, req.url);
        }
    }

    struct FreshStageOnlyHttp;
    impl tearleads_client::ports::HttpPort for FreshStageOnlyHttp {
        fn send(
            &mut self,
            req: &tearleads_client::ports::HttpRequest,
        ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
            if req.method == HttpMethod::Post && req.url.ends_with("/blobs/stages/multipart") {
                let p: Value = serde_json::from_slice(&req.body).unwrap();
                return Ok(json_resp(
                    201,
                    &json!({
                        "stageId": "stage-ghost-1",
                        "uploadId": "up-ghost-1",
                        "organizationId": p["organizationId"],
                        "byteLength": p["byteLength"],
                        "sha256": p["sha256"],
                        "expiresAt": "2026-04-02T00:00:00.000Z",
                        "uploadedParts": [],
                    }),
                ));
            }
            panic!(
                "should have stopped at persist_stage_id without PUT/bind: {:?} {}",
                req.method, req.url
            );
        }
    }

    let dir = TempTestDir::new("att-replace-superseded");
    let mut db = open_chacha_db(&dir, "att.db", 0x56);
    let mut rng = TestRng(0x87);
    let fx = AttachmentTestFixture::new(&mut rng);
    let crypto = PureRustBulkCrypto;
    let clock = FixedClock(1_765_000_000_000);

    let payload = b"replacement attachment payload";
    let blob_id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    let mut store = MemoryBlobStore::new();
    store.write_blob("blob/rep-1", payload).unwrap();
    let pending = staged_pending_attachment(
        "loc-rep",
        "slot-rep",
        "blob/rep-1",
        payload,
        blob_id,
        "stage-rep-1",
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

    // 1. Replacement bind with expected_binding_id = Some("bind-prev-1") verifies ack.previous_binding_id!
    let mut http1 = ReplaceBindHttp {
        plan_len: plan.encrypted_byte_length,
        plan_sha: plan.encrypted_sha256.clone(),
    };
    let mut client1 =
        crate::sync::http::SyncHttpClient::new("https://api.tearleads.test", &mut http1, &clock)
            .unwrap();
    client1
        .set_session(crate::sync::http::SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-secret".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    let mut in1 = upload_input(pending.clone(), "doc-rep", &fx);
    in1.expected_binding_id = Some("bind-prev-1");
    let out1 = upload_and_bind_document_attachment(
        &mut db,
        &mut client1,
        &mut store,
        &crypto,
        &mut rng,
        in1,
        |_c| unreachable!(),
        |_c, _| {
            Ok(Some(VerifiedDocumentBindVersion {
                document_version_vector: "vv-rep".to_owned(),
                processed_through_update_id: None,
            }))
        },
    )
    .unwrap();
    let AttachmentUploadOutcome::Bound { ack, .. } = out1 else {
        panic!("expected Bound, got {out1:?}");
    };
    assert_eq!(ack.previous_binding_id.as_deref(), Some("bind-prev-1"));

    // 2. If pending row is absent at commit time, caller receives SupersededLocalSlot explicitly!
    let _ = delete_pending_attachment(&mut db, "loc-rep", "slot-rep").unwrap();
    let mut http2 = ReplaceBindHttp {
        plan_len: plan.encrypted_byte_length,
        plan_sha: plan.encrypted_sha256,
    };
    let mut client2 =
        crate::sync::http::SyncHttpClient::new("https://api.tearleads.test", &mut http2, &clock)
            .unwrap();
    client2
        .set_session(crate::sync::http::SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-secret".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    let out2 = upload_and_bind_document_attachment(
        &mut db,
        &mut client2,
        &mut store,
        &crypto,
        &mut rng,
        upload_input(pending, "doc-rep", &fx),
        |_c| unreachable!(),
        |_c, _| {
            Ok(Some(VerifiedDocumentBindVersion {
                document_version_vector: "vv-rep-2".to_owned(),
                processed_through_update_id: None,
            }))
        },
    )
    .unwrap();
    assert!(matches!(
        out2,
        AttachmentUploadOutcome::SupersededLocalSlot {
            binding_id: Some(_),
            blob_id: Some(ref bid),
        } if bid == "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
    ));
    assert_eq!(
        list_attachment_blob_projections(&mut db, "loc-rep")
            .unwrap()
            .len(),
        1
    );

    // 3. Fresh stage initiation with pending row ALREADY deleted -> persist_stage_id MUST NOT
    //    resurrect the deleted pending row and returns SupersededLocalSlot BEFORE uploading parts!
    let mut fresh_pending = staged_pending_attachment(
        "loc-ghost",
        "slot-ghost",
        "blob/rep-1",
        payload,
        "ffffffff-ffff-4fff-8fff-ffffffffffff",
        "unused",
    );
    fresh_pending.upload.as_mut().unwrap().multipart = None;
    // Notice: we deliberately DO NOT insert `fresh_pending` into SQLite (simulating concurrent delete)!
    let mut http3 = FreshStageOnlyHttp;
    let mut client3 =
        crate::sync::http::SyncHttpClient::new("https://api.tearleads.test", &mut http3, &clock)
            .unwrap();
    client3
        .set_session(crate::sync::http::SessionContext {
            user_id: "user-test".to_owned(),
            token: "tok-secret".to_owned(),
            issued_at_ms: clock.0,
            login_ws_ticket: None,
        })
        .unwrap();
    let out3 = upload_and_bind_document_attachment(
        &mut db,
        &mut client3,
        &mut store,
        &crypto,
        &mut rng,
        upload_input(fresh_pending, "doc-ghost", &fx),
        |_c| unreachable!(),
        |_c, _| unreachable!(),
    )
    .unwrap();
    assert!(matches!(
        out3,
        AttachmentUploadOutcome::SupersededLocalSlot {
            binding_id: None,
            blob_id: Some(ref bid),
        } if bid == "ffffffff-ffff-4fff-8fff-ffffffffffff"
    ));
    assert_eq!(
        list_pending_attachments(&mut db, "loc-ghost")
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        list_attachment_blob_projections(&mut db, "loc-ghost")
            .unwrap()
            .len(),
        0
    );
}
