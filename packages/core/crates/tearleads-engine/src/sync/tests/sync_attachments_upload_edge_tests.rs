#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, delete_pending_attachment, list_attachment_blob_projections,
    list_pending_attachments, upsert_pending_attachment,
};

use super::sync_attachments_upload_tests::{
    AttachmentTestEnv, bind_ack_from_http_request, completed_stage_json, default_upload_input,
    multipart_init_stage_json, prepare_test_blob_plan,
};
use super::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::blobs::{BlobStorePort, PureRustBulkCrypto};
use crate::sync::attachments::{
    AttachmentUploadOutcome, AttachmentUploadPorts, VerifiedDocumentBindVersion,
    upload_and_bind_document_attachment,
};
use crate::test_support::staged_pending_attachment;

#[test]
fn upload_exhausts_after_max_document_changed_conflicts() {
    let mut env = AttachmentTestEnv::new("att-doc-changed-exhausted", 0x52, 0x82);
    let crypto = PureRustBulkCrypto;
    let payload = b"exhausted document version retries";
    let blob_id = "99999999-9999-4999-8999-999999999999";
    let pending = env.stage_pending(
        ("loc-ex", "slot-ex", "blob/ex-1"),
        payload,
        (blob_id, "stage-ex-1"),
    );

    let plan = prepare_test_blob_plan(blob_id, payload);
    let stage_ok = completed_stage_json(
        "stage-ex-1",
        "up-ex-1",
        plan.encrypted_byte_length,
        &plan.encrypted_sha256,
    );
    let mut responses = vec![json_resp(200, &stage_ok)];
    for _ in 0..4 {
        responses.push(json_resp(
            409,
            &json!({ "code": "attachment_document_changed", "error": "advanced" }),
        ));
    }
    let mut http = ScriptedHttp::new(responses);
    let mut client = authed_client(&mut http, &env.clock);
    let mut ver_calls = 0_u32;
    let outcome = upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(
            &mut env.db,
            &mut client,
            &mut env.store,
            &crypto,
            &mut env.rng,
        ),
        default_upload_input(pending, "doc-ex", &env.fx),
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
        list_pending_attachments(&mut env.db, "loc-ex")
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn expired_initial_part_grant_falls_back_to_fresh_grant_request() {
    struct ExpiredGrantHttp(u32);
    impl HttpPort for ExpiredGrantHttp {
        fn send(
            &mut self,
            req: &HttpRequest,
        ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
            if req.method == HttpMethod::Post && req.url.ends_with("/blobs/stages/multipart") {
                let p: Value = serde_json::from_slice(&req.body).unwrap();
                return Ok(json_resp(
                    201,
                    &multipart_init_stage_json(
                        "stage-exp-1",
                        "up-exp-1",
                        &p,
                        "https://r2-expired.example/part-1",
                        "2025-01-01T00:00:00.000Z",
                    ),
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
                return Ok(bind_ack_from_http_request(req));
            }
            panic!("unexpected request: {:?} {}", req.method, req.url);
        }
    }

    let mut env = AttachmentTestEnv::new("att-expired-grant", 0x55, 0x86);
    let crypto = PureRustBulkCrypto;
    let payload = b"fresh grant fallback bytes";
    env.store.write_blob("blob/exp-1", payload).unwrap();
    let mut pending = staged_pending_attachment("loc-e", "slot-e", "blob/exp-1", payload, "x", "s");
    pending.upload = None;
    upsert_pending_attachment(&mut env.db, &pending).unwrap();

    let mut http = ExpiredGrantHttp(0);
    let mut client = authed_client(&mut http, &env.clock);
    let out = upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(
            &mut env.db,
            &mut client,
            &mut env.store,
            &crypto,
            &mut env.rng,
        ),
        default_upload_input(pending, "doc-exp", &env.fx),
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

struct ReplaceBindHttp {
    plan_len: u64,
    plan_sha: String,
}

impl HttpPort for ReplaceBindHttp {
    fn send(
        &mut self,
        req: &HttpRequest,
    ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
        if req.method == HttpMethod::Get && req.url.contains("/blobs/stages/multipart/") {
            let body =
                completed_stage_json("stage-rep-1", "up-rep-1", self.plan_len, &self.plan_sha);
            return Ok(json_resp(200, &body));
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            return Ok(bind_ack_from_http_request(req));
        }
        panic!("unexpected request: {:?} {}", req.method, req.url);
    }
}

fn run_replace_bind(
    env: &mut AttachmentTestEnv,
    plan_len: u64,
    plan_sha: &str,
    pending: PendingAttachmentRecord,
    expected_binding_id: Option<&str>,
    version_vector: &str,
) -> AttachmentUploadOutcome {
    let crypto = PureRustBulkCrypto;
    let mut http = ReplaceBindHttp {
        plan_len,
        plan_sha: plan_sha.to_owned(),
    };
    let mut client = authed_client(&mut http, &env.clock);
    let mut input = default_upload_input(pending, "doc-rep", &env.fx);
    input.expected_binding_id = expected_binding_id;
    let vv = version_vector.to_owned();
    upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(
            &mut env.db,
            &mut client,
            &mut env.store,
            &crypto,
            &mut env.rng,
        ),
        input,
        |_c| unreachable!(),
        |_c, _| {
            Ok(Some(VerifiedDocumentBindVersion {
                document_version_vector: vv.clone(),
                processed_through_update_id: None,
            }))
        },
    )
    .unwrap()
}

struct NoHttpExpected;
impl HttpPort for NoHttpExpected {
    fn send(
        &mut self,
        req: &HttpRequest,
    ) -> Result<HttpResponse, tearleads_client::ports::PortError> {
        panic!(
            "deleted pending slot must short-circuit BEFORE any HTTP call: {:?} {}",
            req.method, req.url
        );
    }
}

#[test]
fn upload_supports_expected_binding_id_replacement_and_reports_superseded_local_slot() {
    let mut env = AttachmentTestEnv::new("att-replace-superseded", 0x56, 0x87);
    let crypto = PureRustBulkCrypto;
    let payload = b"replacement attachment payload";
    let blob_id = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    let pending = env.stage_pending(
        ("loc-rep", "slot-rep", "blob/rep-1"),
        payload,
        (blob_id, "stage-rep-1"),
    );

    let plan = prepare_test_blob_plan(blob_id, payload);

    // 1. Replacement bind with expected_binding_id = Some("bind-prev-1") verifies ack.previous_binding_id!
    let out1 = run_replace_bind(
        &mut env,
        plan.encrypted_byte_length,
        &plan.encrypted_sha256,
        pending.clone(),
        Some("bind-prev-1"),
        "vv-rep",
    );
    let AttachmentUploadOutcome::Bound { ack, .. } = out1 else {
        panic!("expected Bound, got {out1:?}");
    };
    assert_eq!(ack.previous_binding_id.as_deref(), Some("bind-prev-1"));

    // 2. If pending row is absent at commit time, caller receives SupersededLocalSlot explicitly!
    let _ = delete_pending_attachment(&mut env.db, "loc-rep", "slot-rep").unwrap();
    let out2 = run_replace_bind(
        &mut env,
        plan.encrypted_byte_length,
        &plan.encrypted_sha256,
        pending,
        None,
        "vv-rep-2",
    );
    assert!(matches!(
        out2,
        AttachmentUploadOutcome::SupersededLocalSlot {
            binding_id: Some(_),
            blob_id: Some(ref bid),
        } if bid == "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
    ));
    assert_eq!(
        list_attachment_blob_projections(&mut env.db, "loc-rep")
            .unwrap()
            .len(),
        1
    );

    // 3. Fresh stage initiation with pending row ALREADY deleted -> short-circuits BEFORE
    //    creating an orphaned server stage (zero HTTP calls!) and never resurrects the row!
    let mut fresh_pending = staged_pending_attachment(
        "loc-ghost",
        "slot-ghost",
        "blob/rep-1",
        payload,
        "ffffffff-ffff-4fff-8fff-ffffffffffff",
        "unused",
    );
    fresh_pending.upload.as_mut().unwrap().multipart = None;
    let mut http3 = NoHttpExpected;
    let mut client3 = authed_client(&mut http3, &env.clock);
    let out3 = upload_and_bind_document_attachment(
        AttachmentUploadPorts::new(
            &mut env.db,
            &mut client3,
            &mut env.store,
            &crypto,
            &mut env.rng,
        ),
        default_upload_input(fresh_pending, "doc-ghost", &env.fx),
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
        list_pending_attachments(&mut env.db, "loc-ghost")
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        list_attachment_blob_projections(&mut env.db, "loc-ghost")
            .unwrap()
            .len(),
        0
    );
}
