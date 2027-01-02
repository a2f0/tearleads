//! Simulated multipart blob staging and R2 presigned object-store PUT/GET handlers.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpRequest, HttpResponse};
use tearleads_engine::sync::crypto_blobs::md5_base64;

use crate::server_http::{SIM_R2_ORIGIN, audit_org_access, has_header, json_response};
use crate::server_http_bindings::{
    handle_bind, handle_blob_bytes, handle_blob_download_desc, handle_detach,
    handle_list_attachments,
};
use crate::server_types::{SimMultipartStage, SimServer};

pub(crate) fn handle_r2_signed_request(srv: &mut SimServer, req: &HttpRequest) -> HttpResponse {
    if has_header(&req.headers, "authorization") {
        srv.audit.r2_bearer_leaks = srv.audit.r2_bearer_leaks.saturating_add(1);
    }
    let rest = req.url.strip_prefix(SIM_R2_ORIGIN).unwrap_or("");
    if req.method == HttpMethod::Put && rest.starts_with("/stage/") {
        return handle_r2_stage_put(srv, req, rest);
    }
    if req.method == HttpMethod::Get && rest.starts_with("/blob/") {
        return handle_r2_blob_get(srv, rest);
    }
    json_response(404, &json!({ "error": "unknown r2 url" }))
}

fn handle_r2_stage_put(srv: &mut SimServer, req: &HttpRequest, rest: &str) -> HttpResponse {
    srv.audit.r2_put_count = srv.audit.r2_put_count.saturating_add(1);
    let parts_path: Vec<&str> = rest.split('/').collect();
    let stage_id = parts_path.get(2).copied().unwrap_or("");
    let part_num: u32 = parts_path
        .get(3)
        .and_then(|s| s.split('?').next())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let actual_md5 = md5_base64(&req.body);
    let hdr_md5 = req
        .headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("content-md5"))
        .map(|h| h.value.as_str());
    if hdr_md5 != Some(actual_md5.as_str()) {
        return json_response(400, &json!({ "error": "Content-MD5 mismatch" }));
    }
    let Some(stage) = srv.stages.get_mut(stage_id) else {
        return json_response(404, &json!({ "error": "stage not found" }));
    };
    let etag = format!("\"sim-etag-{stage_id}-{part_num}\"");
    stage
        .parts
        .insert(part_num, (req.body.clone(), etag.clone()));
    HttpResponse {
        status: 200,
        headers: vec![HttpHeader {
            name: "ETag".to_owned(),
            value: etag,
        }],
        body: Vec::new(),
    }
}

pub(crate) fn maybe_tamper_blob_bytes(srv: &mut SimServer, bytes: &mut [u8]) {
    if srv.faults.tamper_blob_downloads > 0 {
        srv.faults.tamper_blob_downloads -= 1;
        srv.audit.adversarial_attacks_injected =
            srv.audit.adversarial_attacks_injected.saturating_add(1);
        if let Some(last) = bytes.last_mut() {
            *last ^= 0xff;
        }
    }
}

fn handle_r2_blob_get(srv: &mut SimServer, rest: &str) -> HttpResponse {
    let blob_id = rest
        .strip_prefix("/blob/")
        .and_then(|s| s.split('?').next())
        .unwrap_or("");
    let Some(mut bytes) = srv.blobs.get(blob_id).cloned() else {
        return json_response(404, &json!({ "error": "blob not found" }));
    };
    maybe_tamper_blob_bytes(srv, &mut bytes);
    HttpResponse {
        status: 200,
        headers: vec![HttpHeader {
            name: "Content-Type".to_owned(),
            value: "application/octet-stream".to_owned(),
        }],
        body: bytes,
    }
}

pub(crate) fn handle_blob_route(
    srv: &mut SimServer,
    device_id: &str,
    authed_user: &str,
    req: &HttpRequest,
    path: &str,
) -> HttpResponse {
    if req.method == HttpMethod::Post && path == "/blobs/stages/multipart" {
        return handle_stage_init(srv, device_id, req);
    }
    if req.method == HttpMethod::Get && path.starts_with("/blobs/stages/multipart/") {
        let sid = path.strip_prefix("/blobs/stages/multipart/").unwrap_or("");
        return handle_stage_get(srv, sid);
    }
    if req.method == HttpMethod::Post
        && path.starts_with("/blobs/stages/multipart/")
        && path.ends_with("/upload")
    {
        return handle_part_grant(srv, req, path);
    }
    if req.method == HttpMethod::Post && path.ends_with("/attachment-bindings") {
        return handle_bind(srv, device_id, authed_user, req, path);
    }
    if req.method == HttpMethod::Post && path.ends_with("/detach") {
        return handle_detach(srv, device_id, authed_user, req, path);
    }
    if req.method == HttpMethod::Get && path.ends_with("/attachments") {
        let doc_id = path
            .strip_prefix("/documents/")
            .and_then(|s| s.strip_suffix("/attachments"))
            .unwrap_or("");
        return handle_list_attachments(srv, authed_user, doc_id);
    }
    if req.method == HttpMethod::Get && path.ends_with("/download") {
        let blob_id = path
            .strip_prefix("/blobs/")
            .and_then(|s| s.strip_suffix("/download"))
            .unwrap_or("");
        return handle_blob_download_desc(srv, authed_user, blob_id);
    }
    if req.method == HttpMethod::Get && path.ends_with("/bytes") {
        let blob_id = path
            .strip_prefix("/blobs/")
            .and_then(|s| s.strip_suffix("/bytes"))
            .unwrap_or("");
        return handle_blob_bytes(srv, authed_user, blob_id);
    }
    json_response(404, &json!({ "error": "unhandled blob route" }))
}

fn handle_stage_init(srv: &mut SimServer, device_id: &str, req: &HttpRequest) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let org_id = body
        .get("organizationId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    audit_org_access(srv, device_id, &org_id);
    let byte_length = body.get("byteLength").and_then(Value::as_u64).unwrap_or(0);
    let sha256 = body
        .get("sha256")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let seq = srv.alloc_seq();
    let stage_id = format!("sim-stage-{seq}");
    let upload_id = format!("sim-upload-{seq}");
    srv.stages.insert(
        stage_id.clone(),
        SimMultipartStage {
            stage_id: stage_id.clone(),
            upload_id: upload_id.clone(),
            organization_id: org_id.clone(),
            byte_length,
            sha256: sha256.clone(),
            parts: BTreeMap::new(),
            promoted: false,
        },
    );
    let grants: Vec<Value> = body
        .get("firstParts")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|fp| {
                    let pn = fp.get("partNumber").and_then(Value::as_u64).unwrap_or(1);
                    json!({
                        "partNumber": pn,
                        "byteLength": fp.get("byteLength").cloned().unwrap_or(json!(0)),
                        "contentMd5": fp.get("contentMd5").cloned().unwrap_or(json!("")),
                        "source": {
                            "kind": "signed-url",
                            "url": format!("{SIM_R2_ORIGIN}/stage/{stage_id}/{pn}?sig=sim"),
                            "expiresAt": "2030-01-01T00:00:00.000Z",
                        },
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    json_response(
        200,
        &json!({
            "stageId": stage_id,
            "uploadId": upload_id,
            "organizationId": org_id,
            "byteLength": byte_length,
            "sha256": sha256,
            "expiresAt": "2030-01-01T00:00:00.000Z",
            "uploadedParts": [],
            "partUploads": grants,
        }),
    )
}

fn handle_stage_get(srv: &mut SimServer, stage_id: &str) -> HttpResponse {
    if srv.faults.forge_already_bound_adoptions > 0 {
        srv.faults.forge_already_bound_adoptions -= 1;
        srv.audit.adversarial_attacks_injected =
            srv.audit.adversarial_attacks_injected.saturating_add(1);
        return json_response(
            404,
            &json!({ "code": "multipart_blob_stage_not_found", "error": "forged 404" }),
        );
    }
    let Some(stage) = srv.stages.get(stage_id) else {
        return json_response(
            404,
            &json!({ "code": "multipart_blob_stage_not_found", "error": "missing stage" }),
        );
    };
    if stage.promoted {
        return json_response(
            404,
            &json!({ "code": "multipart_blob_stage_not_found", "error": "already promoted" }),
        );
    }
    let total_uploaded: u64 = stage
        .parts
        .values()
        .map(|(b, _)| u64::try_from(b.len()).unwrap_or(0))
        .sum();
    let uploaded_parts: Vec<Value> = stage
        .parts
        .iter()
        .map(|(pn, (b, etag))| {
            json!({
                "partNumber": pn,
                "byteLength": b.len(),
                "etag": etag,
            })
        })
        .collect();
    json_response(
        200,
        &json!({
            "stageId": stage.stage_id,
            "uploadId": stage.upload_id,
            "organizationId": stage.organization_id,
            "byteLength": stage.byte_length,
            "sha256": stage.sha256,
            "completed": total_uploaded == stage.byte_length,
            "expiresAt": "2030-01-01T00:00:00.000Z",
            "uploadedParts": uploaded_parts,
        }),
    )
}

fn handle_part_grant(srv: &SimServer, req: &HttpRequest, path: &str) -> HttpResponse {
    let segs: Vec<&str> = path.split('/').collect();
    let stage_id = segs.get(4).copied().unwrap_or("");
    let part_num: u32 = segs.get(6).and_then(|s| s.parse().ok()).unwrap_or(1);
    let body: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
    let Some(stage) = srv.stages.get(stage_id) else {
        return json_response(404, &json!({ "code": "multipart_blob_stage_not_found" }));
    };
    json_response(
        200,
        &json!({
            "stageId": stage.stage_id,
            "uploadId": stage.upload_id,
            "partNumber": part_num,
            "byteLength": body.get("byteLength").cloned().unwrap_or(json!(0)),
            "contentMd5": body.get("contentMd5").cloned().unwrap_or(json!("")),
            "source": {
                "kind": "signed-url",
                "url": format!("{SIM_R2_ORIGIN}/stage/{stage_id}/{part_num}?sig=fresh"),
                "expiresAt": "2030-01-01T00:00:00.000Z",
            },
        }),
    )
}
