//! Live step-driven `AttachmentSync` test inside `WasmSyncRuntime` over the
//! encrypted host blob store (stage -> multipart init -> part PUT -> signed
//! attachment bind -> hydrate list).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_attachment_blob_projections, upsert_pending_attachment,
};
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::hex_lower;

use crate::host_bridge::HostStoragePort;
use crate::tests::test_blob_key_b64;
use crate::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};

#[test]
fn live_attachment_sync_uploads_binds_and_hydrates_over_encrypted_blob_store() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let _ = call_ok(
        &host,
        &mut state,
        "installBlobKey",
        &json!({
            "blobKeyBase64": test_blob_key_b64(),
            "blobNamespace": "ns-attach-live",
        }),
    );
    let plaintext = b"Encrypted attachment bytes for live AttachmentSync!";
    let sha = hex_lower(&sha256_bytes(plaintext));
    let storage_key = "att-local-blob-1";
    let _ = call_ok(
        &host,
        &mut state,
        "writeBlob",
        &json!({
            "storageKey": storage_key,
            "dataBase64": encode_canonical_base64(plaintext),
        }),
    );

    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "appKind": "documents",
            "localId": "local-att-1",
            "documentId": DOC_ID,
            "containerId": CTR_ID,
            "organizationId": ORG_ID,
            "documentKind": "note",
            "title": "With Attachment",
            "text": "See attached file",
            "runtimePeerSeed": RUNTIME_SEED,
            "attachments": [{
                "slotId": "slot-1",
                "name": "report.txt",
                "mimeType": "text/plain",
                "byteLength": plaintext.len(),
                "contentSha256": sha,
            }],
            "attachmentProjections": [{
                "slotId": "slot-1",
                "storageKey": storage_key,
                "name": "report.txt",
                "mimeType": "text/plain",
                "byteLength": plaintext.len(),
                "contentSha256": sha,
            }],
        }),
    );

    {
        let mut storage = HostStoragePort::new(&host);
        upsert_pending_attachment(
            &mut storage,
            &PendingAttachmentRecord {
                local_id: "local-att-1".to_owned(),
                slot_id: "slot-1".to_owned(),
                name: "report.txt".to_owned(),
                mime_type: Some("text/plain".to_owned()),
                storage_key: storage_key.to_owned(),
                byte_length: i64::try_from(plaintext.len()).unwrap(),
                content_sha256: sha.clone(),
                created_at: "2026-04-07T00:00:00.000Z".to_owned(),
                requeued: false,
                upload: None,
            },
        )
        .unwrap();
    }
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestAttachmentSync",
        &json!({ "localId": "local-att-1", "documentId": DOC_ID }),
    );

    let mut saw_multipart_init = false;
    let mut saw_part_put = false;
    let mut saw_bind = false;
    let mut saw_list_attachments = false;
    let mut expected_blob_id = String::new();
    let mut step = call_ok(&host, &mut state, "syncStep", &json!({}));

    for _ in 0..24 {
        let Some((rid, method, url, body)) = find_http_effect(&step) else {
            let next = call_ok(&host, &mut state, "syncStep", &json!({}));
            if find_http_effect(&next).is_none() {
                break;
            }
            step = next;
            continue;
        };
        if method == "POST" && url.ends_with("/documents/writer-projections/query") {
            step = deliver_http_json(&host, &mut state, rid, 200, &fixture.projection);
        } else if method == "POST" && url.ends_with("/sync") {
            let committed: Vec<String> = body["outgoingUpdates"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|u| u["id"].as_str().map(str::to_owned))
                .collect();
            step = deliver_http_json(
                &host,
                &mut state,
                rid,
                200,
                &json!({
                    "documentId": DOC_ID,
                    "commitLsn": "0/0",
                    "commitLsnMode": "untracked",
                    "acceptedOutgoingUpdateIds": committed,
                    "contentKeyBundles": [],
                    "updates": [],
                    "pullPage": {
                        "hasMore": false,
                        "nextCursor": Value::Null,
                        "throughUpdateCount": 0,
                        "throughUpdateId": Value::Null,
                    },
                }),
            );
        } else if method == "POST" && url.ends_with("/blobs/stages/multipart") {
            saw_multipart_init = true;
            let req_parts = body["firstParts"].as_array().unwrap();
            let part = &req_parts[0];
            step = deliver_http_json(
                &host,
                &mut state,
                rid,
                200,
                &json!({
                    "stageId": "stage-1",
                    "uploadId": "up-1",
                    "organizationId": ORG_ID,
                    "byteLength": body["byteLength"],
                    "sha256": body["sha256"],
                    "completed": false,
                    "expiresAt": "2026-04-08T00:00:00.000Z",
                    "uploadedParts": [],
                    "partUploads": [{
                        "partNumber": part["partNumber"],
                        "byteLength": part["byteLength"],
                        "contentMd5": part["contentMd5"],
                        "source": {
                            "kind": "signed-url",
                            "url": "https://r2.example/upload/part-1",
                            "expiresAt": "2026-04-08T00:00:00.000Z",
                        },
                    }],
                }),
            );
        } else if method == "PUT" && url.contains("r2.example/upload/part-1") {
            saw_part_put = true;
            step = call_ok(
                &host,
                &mut state,
                "syncDeliverHttpResponse",
                &json!({
                    "requestId": rid,
                    "status": 200,
                    "headers": [{ "name": "etag", "value": "\"etag-part-1\"" }],
                    "bodyBase64": "",
                }),
            );
        } else if method == "POST" && url.contains("/attachment-bindings") {
            saw_bind = true;
            assert_eq!(body["body"]["slotId"], "slot-1");
            let blob_id = url
                .split("/blobs/")
                .nth(1)
                .and_then(|s| s.split('/').next())
                .unwrap()
                .to_owned();
            expected_blob_id.clone_from(&blob_id);
            let event_json = serde_json::to_string(&body["event"]).unwrap();
            let event_canon = parse_canonical_json(&event_json).unwrap();
            let event_hash = hex_lower(&keying_domain_hash(
                KeyingHashDomain::AccessEvent,
                &event_canon,
            ));
            let hdr_json = serde_json::to_string(&body["stagedBlob"]["writeHeader"]).unwrap();
            let hdr_canon = parse_canonical_json(&hdr_json).unwrap();
            let write_header_hash = hex_lower(&keying_domain_hash(
                KeyingHashDomain::WriteHeader,
                &hdr_canon,
            ));
            step = deliver_http_json(
                &host,
                &mut state,
                rid,
                200,
                &json!({
                    "bindingId": body["body"]["bindingId"],
                    "blobId": blob_id,
                    "documentId": DOC_ID,
                    "slotId": "slot-1",
                    "previousBindingId": Value::Null,
                    "documentManifestHash": body["body"]["documentManifestHash"],
                    "blobAccessManifestHash": body["stagedBlob"]["writeHeader"]["accessManifestHash"],
                    "blobKeyTargetHash": body["contentKeyBundle"]["targetHash"],
                    "contentKeyEpoch": body["contentKeyBundle"]["contentKeyEpoch"],
                    "eventHash": event_hash,
                    "writeHeaderHash": write_header_hash,
                }),
            );
        } else if method == "GET" && url.ends_with(&format!("/documents/{DOC_ID}/attachments")) {
            saw_list_attachments = true;
            step = deliver_http_json(&host, &mut state, rid, 200, &json!([]));
        } else {
            panic!("unexpected HTTP during attachment sync: {method} {url}");
        }
    }

    assert!(
        saw_multipart_init,
        "expected multipart init, last step={step}"
    );
    assert!(saw_part_put, "expected R2 part PUT");
    assert!(saw_bind, "expected signed attachment bind POST");
    assert!(saw_list_attachments, "expected hydrate attachment list GET");

    let mut storage = HostStoragePort::new(&host);
    let projections = list_attachment_blob_projections(&mut storage, "local-att-1").unwrap();
    assert_eq!(projections.len(), 1);
    assert_eq!(
        projections[0].blob_id.as_deref(),
        Some(expected_blob_id.as_str())
    );
    assert_eq!(projections[0].content_sha256, sha);
}
