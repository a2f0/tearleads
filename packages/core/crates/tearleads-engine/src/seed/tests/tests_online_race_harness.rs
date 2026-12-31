#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Shared mock server and signed-update builders for online seed race,
//! purge-proof, and founding-update regression tests.

use std::cell::RefCell;
use std::collections::BTreeMap;

use loro::{ExportMode, LoroDoc};
use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{
    create_document, export_full_history_snapshot, get_import_blob_metadata, import_updates,
};
use crate::sync::crypto_records::{
    DocumentUpdateRecordMeta, decrypt_document_loro_update, encrypt_document_loro_update,
};
use crate::sync::document_write::{WriteHeaderSignInput, random_uuid_v4, sign_write_header};
use crate::sync::hex_lower;
use crate::sync::mutations::{AccessEventSignInput, sign_access_event};
use crate::sync::projections::unwrap_document_dek_from_targets;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_test_helpers::{
    UserActor, ack_from_mutation_request, status_resp,
};
use crate::test_support::TestRng;

use super::tests_doc_recovery::push_served_updates;
use super::tests_idempotency::child_projection_from_create;
use super::tests_metadata_guards::build_meta_doc_projection;
use super::tests_online_resume::{
    doc_create_ack, handle_attachment_upload_http, handle_document_sync_ack,
};

pub(super) struct RaceMockServer {
    pub(super) projections: BTreeMap<String, Value>,
    pub(super) doc_projections: BTreeMap<String, Value>,
    pub(super) stored_updates: BTreeMap<String, Vec<Value>>,
    pub(super) remote_attachments: BTreeMap<String, Vec<Value>>,
    pub(super) purge_proofs: BTreeMap<String, Value>,
    pub(super) purged_doc_status: BTreeMap<String, u16>,
    pub(super) force_409_existing: bool,
    pub(super) refuse_first_bind_with_peer_update: Option<(String, Value)>,
    pub(super) staged_blob: Option<Value>,
    pub(super) blob_stages: usize,
    pub(super) bind_posts: usize,
    pub(super) downloads: usize,
    pub(super) doc_post_ids: Vec<String>,
}

impl RaceMockServer {
    pub(super) fn new(root_proj: Value) -> Self {
        Self {
            projections: BTreeMap::from([("ctr-root".to_owned(), root_proj)]),
            doc_projections: BTreeMap::new(),
            stored_updates: BTreeMap::new(),
            remote_attachments: BTreeMap::new(),
            purge_proofs: BTreeMap::new(),
            purged_doc_status: BTreeMap::new(),
            force_409_existing: false,
            refuse_first_bind_with_peer_update: None,
            staged_blob: None,
            blob_stages: 0,
            bind_posts: 0,
            downloads: 0,
            doc_post_ids: Vec::new(),
        }
    }
}

pub(super) fn handle_race_mock_http(
    req: &HttpRequest,
    srv: &RefCell<RaceMockServer>,
) -> HttpResponse {
    let mut st = srv.borrow_mut();
    if let Some(resp) = handle_query_or_container_http(req, &mut st) {
        return resp;
    }
    if let Some(resp) = handle_doc_or_purge_http(req, &mut st) {
        return resp;
    }
    handle_blob_race_http(req, &mut st)
}

fn handle_query_or_container_http(
    req: &HttpRequest,
    st: &mut RaceMockServer,
) -> Option<HttpResponse> {
    if req.url.ends_with("/containers/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let cid = body["containerIds"][0].as_str().unwrap();
        return Some(encode_container_query_response(&[st
            .projections
            .get(cid)
            .unwrap()]));
    }
    if req.url.ends_with("/documents/writer-projections/query") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let did = body["documentIds"][0].as_str().unwrap();
        if let Some(proj) = st.doc_projections.get(did) {
            return Some(encode_document_query_response(proj));
        }
        return Some(status_resp(
            200,
            &json!({
                "bundles": {}, "omittedBundles": [], "policyEvidenceByOrganization": {},
                "results": [{ "documentId": did, "failure": { "status": 404, "code": "not_found", "error": "purged" } }]
            }),
        ));
    }
    if req.url.ends_with("/containers/with-metadata-document") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let mut ctr_req = body["container"].clone();
        let cid = ctr_req["event"]["objectId"].as_str().unwrap().to_owned();
        if st.force_409_existing && st.projections.contains_key(&cid) {
            return Some(status_resp(
                409,
                &json!({ "code": "conflict", "error": "exists" }),
            ));
        }
        let pid = ctr_req["body"]["parentContainerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let sys_slot = body.get("systemSlot").and_then(Value::as_str);
        let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&pid), sys_slot);
        if let Some(slot) = sys_slot {
            ctr_req["body"]["systemSlot"] = json!(slot);
        }
        let parent_proj = st.projections.get(&pid).unwrap().clone();
        let child_proj = child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack);
        let (mid, mproj) = build_meta_doc_projection(&body["metadataDocument"], &child_proj);
        st.projections.insert(cid, child_proj);
        st.doc_projections.insert(mid, mproj);
        return Some(status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        ));
    }
    None
}

fn handle_doc_or_purge_http(req: &HttpRequest, st: &mut RaceMockServer) -> Option<HttpResponse> {
    if req.url.ends_with("/purge") && req.url.contains("/documents/") {
        let doc_id = extract_doc_id(&req.url, "/purge");
        return Some(st.purge_proofs.get(doc_id).map_or_else(
            || {
                status_resp(
                    404,
                    &json!({ "code": "not_found", "error": "no purge proof" }),
                )
            },
            |proof| status_resp(200, proof),
        ));
    }
    if req.url.ends_with("/sync") && req.url.contains("/documents/") {
        let doc_id = extract_doc_id(&req.url, "/sync").to_owned();
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let outgoing = body["outgoingUpdates"].as_array().unwrap();
        if !outgoing.is_empty() {
            push_served_updates(&mut st.stored_updates, &doc_id, outgoing);
            return Some(handle_document_sync_ack(req));
        }
        let updates = st.stored_updates.get(&doc_id).cloned().unwrap_or_default();
        let through_id = updates
            .last()
            .and_then(|u| u.get("id"))
            .cloned()
            .unwrap_or(Value::Null);
        return Some(status_resp(
            200,
            &json!({
                "documentId": doc_id, "commitLsn": "0/16B3749", "commitLsnMode": "tracked",
                "acceptedOutgoingUpdateIds": [], "contentKeyBundles": [],
                "pullPage": { "hasMore": false, "nextCursor": Value::Null, "throughUpdateCount": updates.len(), "throughUpdateId": through_id },
                "updates": updates,
            }),
        ));
    }
    if req.url.ends_with("/attachments") && req.url.contains("/documents/") {
        let list = st
            .remote_attachments
            .get(extract_doc_id(&req.url, "/attachments"))
            .cloned()
            .unwrap_or_default();
        return Some(status_resp(200, &json!({ "attachments": list })));
    }
    if req.url.ends_with("/documents") {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let doc_id = body["event"]["objectId"].as_str().unwrap().to_owned();
        st.doc_post_ids.push(doc_id.clone());
        if let Some(&status) = st.purged_doc_status.get(&doc_id) {
            return Some(status_resp(
                status,
                &json!({ "code": "purged", "error": "purged" }),
            ));
        }
        if st.force_409_existing && st.doc_projections.contains_key(&doc_id) {
            return Some(status_resp(
                409,
                &json!({ "code": "conflict", "error": "exists" }),
            ));
        }
        let cid = body["body"]["containerId"].as_str().unwrap();
        let ctr_proj = st.projections.get(cid).unwrap().clone();
        let (stored_id, doc_proj) = build_meta_doc_projection(&body, &ctr_proj);
        st.doc_projections.insert(stored_id.clone(), doc_proj);
        if let Some(updates) = body
            .pointer("/initialSync/outgoingUpdates")
            .and_then(Value::as_array)
        {
            push_served_updates(&mut st.stored_updates, &stored_id, updates);
        }
        return Some(status_resp(201, &doc_create_ack(&body)));
    }
    None
}

fn handle_blob_race_http(req: &HttpRequest, st: &mut RaceMockServer) -> HttpResponse {
    if req.url.ends_with("/download") {
        st.downloads += 1;
        return status_resp(503, &json!({ "code": "blocked", "error": "no download" }));
    }
    if req.url.ends_with("/blobs/stages/multipart") {
        st.blob_stages += 1;
        let p: Value = serde_json::from_slice(&req.body).unwrap();
        st.staged_blob = Some(json!({
            "stageId": "stage-seed-1", "uploadId": "upload-seed-1",
            "organizationId": p["organizationId"], "byteLength": p["byteLength"],
            "sha256": p["sha256"], "completed": false,
            "expiresAt": "2026-04-02T00:00:00.000Z", "uploadedParts": [],
        }));
    }
    if req.url.ends_with("/blobs/stages/multipart/stage-seed-1") {
        return status_resp(200, st.staged_blob.as_ref().unwrap());
    }
    if req.url.contains("upload.tearleads.test/part/")
        && let Some(stage) = st.staged_blob.as_mut()
    {
        stage["uploadedParts"] = json!([{
            "partNumber": 1, "byteLength": req.body.len(), "etag": "\"etag-part-1\"",
        }]);
    }
    if req.url.ends_with("/attachment-bindings") {
        st.bind_posts += 1;
        if let Some((target_doc_id, peer_upd)) = st.refuse_first_bind_with_peer_update.take() {
            st.stored_updates
                .entry(target_doc_id)
                .or_default()
                .push(peer_upd);
            return status_resp(
                409,
                &json!({
                    "code": "attachment_document_changed",
                    "error": "document changed while bind was in flight"
                }),
            );
        }
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let doc_id = body["body"]["documentId"].as_str().unwrap().to_owned();
        let slot_id = body["body"]["slotId"].as_str().unwrap().to_owned();
        let binding_id = body["body"]["bindingId"].as_str().unwrap().to_owned();
        let blob_id = body["event"]["objectId"].as_str().unwrap().to_owned();
        let doc_mh = body["body"]["documentManifestHash"].as_str().unwrap();
        st.remote_attachments
            .entry(doc_id)
            .or_default()
            .push(json!({
                "bindingId": binding_id, "blobId": blob_id, "slotId": slot_id,
                "documentManifestHash": doc_mh,
                "bindingEvent": { "event": body["event"], "body": body["body"] },
                "writeHeader": body["writeHeader"],
                "blobKekTargets": { "targets": [] },
                "writeAuthorization": { "targets": [] },
                "contentKeyBundle": { "contentKeyEpoch": 1 },
            }));
    }
    handle_attachment_upload_http(req)
}

fn extract_doc_id<'a>(url: &'a str, suffix: &str) -> &'a str {
    url.split("/documents/")
        .nth(1)
        .unwrap()
        .strip_suffix(suffix)
        .unwrap()
}

fn unwrap_test_doc_dek(
    doc_id: &str,
    doc_proj: &Value,
    root_kek_epoch_id: &str,
    root_kek: &[u8; 32],
) -> Zeroizing<[u8; 32]> {
    let keks = StringMap::from([(root_kek_epoch_id.to_owned(), Zeroizing::new(*root_kek))]);
    let bundle = &doc_proj["contentKeyBundle"];
    let commitment = bundle["contentKeyCommitment"].as_str().unwrap();
    let targets = bundle["targets"].as_array();
    unwrap_document_dek_from_targets(doc_id, 1, commitment, targets, &keks)
        .unwrap()
        .unwrap()
}

fn sign_encrypted_update_json(
    rng: &mut TestRng,
    signer: &UserActor,
    doc_id: &str,
    doc_proj: &Value,
    dek: &[u8; 32],
    update_id: &str,
    blob: &[u8],
) -> Value {
    let crypto = PureRustBulkCrypto;
    let blob_meta = get_import_blob_metadata(blob).unwrap();
    let meta = DocumentUpdateRecordMeta {
        organization_id: "org-1",
        document_id: doc_id,
        content_key_epoch: 1,
        update_id,
        partial_start_vv: &blob_meta.partial_start_version_vector,
        partial_end_vv: &blob_meta.partial_end_version_vector,
        dependency_vv: &blob_meta.dependency_version_vector,
    };
    let enc = encrypt_document_loro_update(&crypto, rng, dek, &meta, blob).unwrap();
    let doc_mh = doc_proj["documentManifest"]["manifestHash"]
        .as_str()
        .unwrap();
    let target_hash = doc_proj["documentKekTargets"]["documentKeyTargetHash"]
        .as_str()
        .unwrap();
    let leaf_mh = doc_proj["authorizingContainerPaths"][0]["path"][0]["manifestHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let wh = sign_write_header(
        rng,
        &WriteHeaderSignInput {
            organization_id: "org-1",
            object_kind: "document",
            object_id: doc_id,
            access_manifest_hash: doc_mh,
            content_key_epoch: 1,
            target_hash,
            content_record_id: update_id,
            nonce_domain_hash: &enc.nonce_domain_hash,
            metadata_hash: &enc.metadata_hash,
            ciphertext_hash: &enc.ciphertext_hash,
            dependency_manifest_hashes: &[leaf_mh],
            writer_user_id: &signer.author.signer_user_id,
            writer_device_id: &signer.author.signer_device_id,
            writer_public_key: &signer.author.signer_public_key,
            signed_at: "2026-04-01T00:00:05.000Z",
        },
        &signer.author.signer_secret_key,
    )
    .unwrap();
    json!({
        "id": update_id,
        "documentId": doc_id,
        "accessEpoch": 1,
        "authorFingerprint": hex_lower(&sha256_bytes(&signer.author.signer_public_key)),
        "dependencyVersionVector": blob_meta.dependency_version_vector,
        "partialStartVersionVector": blob_meta.partial_start_version_vector,
        "partialEndVersionVector": blob_meta.partial_end_version_vector,
        "plaintextHash": enc.plaintext_hash,
        "encryptedData": enc.encrypted_data,
        "writeHeader": wh.header_json,
        "createdAt": "2026-04-01T00:00:05.000Z",
    })
}

#[derive(Clone, Copy)]
pub(super) struct PeerUpdateTarget<'a> {
    pub(super) root_kek_epoch_id: &'a str,
    pub(super) root_kek: &'a [u8; 32],
    pub(super) doc_id: &'a str,
    pub(super) doc_proj: &'a Value,
}

pub(super) fn build_signed_peer_update(
    rng: &mut TestRng,
    alice: &UserActor,
    target: PeerUpdateTarget<'_>,
    existing_updates: &[Value],
    mutate_doc: impl FnOnce(&LoroDoc),
) -> Value {
    let crypto = PureRustBulkCrypto;
    let dek = unwrap_test_doc_dek(
        target.doc_id,
        target.doc_proj,
        target.root_kek_epoch_id,
        target.root_kek,
    );
    let doc = create_document(b"peer-device-edit").unwrap();
    for u in existing_updates {
        let meta = DocumentUpdateRecordMeta {
            organization_id: "org-1",
            document_id: target.doc_id,
            content_key_epoch: 1,
            update_id: u["id"].as_str().unwrap(),
            partial_start_vv: u["partialStartVersionVector"].as_str().unwrap(),
            partial_end_vv: u["partialEndVersionVector"].as_str().unwrap(),
            dependency_vv: u["dependencyVersionVector"].as_str().unwrap(),
        };
        let plain = decrypt_document_loro_update(
            &crypto,
            &dek,
            &meta,
            u["plaintextHash"].as_str().unwrap(),
            u["encryptedData"].as_str().unwrap(),
        )
        .unwrap();
        import_updates(&doc, &[plain]).unwrap();
    }
    let before = doc.oplog_vv();
    mutate_doc(&doc);
    let delta = doc.export(ExportMode::updates(&before)).unwrap();
    let update_id = random_uuid_v4(rng).unwrap();
    sign_encrypted_update_json(
        rng,
        alice,
        target.doc_id,
        target.doc_proj,
        &dek,
        &update_id,
        &delta,
    )
}

pub(super) fn build_forged_founding_update(
    rng: &mut TestRng,
    signer: &UserActor,
    root_kek_epoch_id: &str,
    root_kek: &[u8; 32],
    doc_id: &str,
    doc_proj: &Value,
    note_text: &str,
) -> Value {
    let dek = unwrap_test_doc_dek(doc_id, doc_proj, root_kek_epoch_id, root_kek);
    let doc = create_document(b"forged-founding").unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, note_text).unwrap();
    let snap = export_full_history_snapshot(&doc).unwrap();
    let update_id = random_uuid_v4(rng).unwrap();
    sign_encrypted_update_json(rng, signer, doc_id, doc_proj, &dek, &update_id, &snap)
}

pub(super) fn build_valid_purge_proof(
    rng: &mut TestRng,
    alice: &UserActor,
    root_proj: &Value,
    doc_id: &str,
    doc_proj: &Value,
) -> Value {
    let doc_mh = doc_proj["documentManifest"]["manifestHash"]
        .as_str()
        .unwrap();
    let ctr_mh = root_proj["path"][0]["manifestHash"].as_str().unwrap();
    let body = json!({
        "authorizingContainerManifestHashes": [ctr_mh],
        "containerId": "ctr-root",
        "containerManifestHash": ctr_mh,
        "documentManifestHash": doc_mh,
        "eventType": "document.purge",
    });
    let signed = sign_access_event(
        rng,
        &AccessEventSignInput {
            object_kind: "document",
            object_id: doc_id,
            organization_id: "org-1",
            event_type: "document.purge",
            previous_manifest_hash: Some(doc_mh),
            dependency_manifest_hashes: &[ctr_mh.to_owned()],
            body: &body,
            event_id: "ev-purge-note-0",
            signed_at: "2026-04-01T00:01:00.000Z",
        },
        &alice.author,
    )
    .unwrap();
    json!({
        "documentId": doc_id,
        "documentManifest": doc_proj["documentManifest"],
        "authorizingContainerPath": root_proj["path"],
        "purgeEvent": { "event": signed.event, "body": body },
    })
}

pub(super) fn count_pending_rows(db: &mut impl StoragePort) -> i64 {
    let res = db
        .exec(&SqlQuery {
            sql: r#"SELECT COUNT(*) FROM "document_pending_attachments""#.to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    match res.rows.first().and_then(|r| r.columns.values().next()) {
        Some(SqlValue::Integer(n)) => *n,
        other => panic!("unexpected count: {other:?}"),
    }
}
