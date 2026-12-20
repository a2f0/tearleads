//! Live step-driven `AttachmentSync` test inside `WasmSyncRuntime` over the
//! encrypted host blob store (stage -> multipart init -> part PUT -> signed
//! attachment bind -> hydrate list).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    PendingAttachmentRecord, list_attachment_blob_projections, upsert_pending_attachment,
};
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_core::canonical::{KeyingHashDomain, keying_domain_hash, parse_canonical_json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::hex_lower;

use crate::host_bridge::HostStoragePort;
use crate::session_state::WasmEngineState;
use crate::test_host::NativeCallbackHost;
use crate::tests::test_blob_key_b64;
use crate::tests_live_sync::{CTR_ID, DOC_ID, ORG_ID, RUNTIME_SEED, setup_authed_engine};
use crate::tests_live_sync_fixtures::{
    build_doc_projection_fixture, call_ok, deliver_http_json, find_http_effect,
};

#[path = "tests_live_sync_attach_refused.rs"]
mod refused;
#[path = "tests_live_sync_attach_restored.rs"]
mod restored;

#[derive(Default)]
struct AttachmentHttpTrace {
    seen_steps: Vec<&'static str>,
    expected_blob_id: String,
}

pub(crate) fn seed_pending_attachment_doc(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    plaintext: &[u8],
    storage_key: &str,
) -> String {
    let sha = hex_lower(&sha256_bytes(plaintext));
    let _ = call_ok(
        host,
        state,
        "installBlobKey",
        &json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-attach-live" }),
    );
    let _ = call_ok(
        host,
        state,
        "writeBlob",
        &json!({ "storageKey": storage_key, "dataBase64": encode_canonical_base64(plaintext) }),
    );
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "appKind": "documents", "localId": local_id, "documentId": DOC_ID,
            "containerId": CTR_ID, "organizationId": ORG_ID, "documentKind": "note",
            "title": "With Attachment", "text": "See attached file",
            "runtimePeerSeed": RUNTIME_SEED,
            "attachments": [{
                "slotId": "slot-1", "name": "report.txt", "mimeType": "text/plain",
                "byteLength": plaintext.len(), "contentSha256": sha,
            }],
            "attachmentProjections": [{
                "slotId": "slot-1", "storageKey": storage_key, "name": "report.txt",
                "mimeType": "text/plain", "byteLength": plaintext.len(), "contentSha256": sha,
            }],
        }),
    );
    let mut storage = HostStoragePort::new(host);
    upsert_pending_attachment(
        &mut storage,
        &PendingAttachmentRecord {
            local_id: local_id.to_owned(),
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
    let _ = call_ok(
        host,
        state,
        "syncRequestAttachmentSync",
        &json!({ "localId": local_id, "documentId": DOC_ID }),
    );
    sha
}

fn respond_attachment_bind(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    rid: u64,
    url: &str,
    body: &Value,
    trace: &mut AttachmentHttpTrace,
) -> Value {
    trace.seen_steps.push("bind");
    assert_eq!(body["body"]["slotId"], "slot-1");
    let blob_id = url
        .split("/blobs/")
        .nth(1)
        .and_then(|s| s.split('/').next())
        .unwrap()
        .to_owned();
    trace.expected_blob_id.clone_from(&blob_id);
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
    deliver_http_json(
        host,
        state,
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
    )
}

fn drive_attachment_sync_http(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    projection: &Value,
) -> (AttachmentHttpTrace, Value) {
    drive_attachment_sync_with(host, state, projection, |_| {})
}

/// `during_listing` runs while the runtime waits for a list of attachments.
fn drive_attachment_sync_with(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    projection: &Value,
    mut during_listing: impl FnMut(&mut WasmEngineState),
) -> (AttachmentHttpTrace, Value) {
    let mut trace = AttachmentHttpTrace::default();
    let mut step = call_ok(host, state, "syncStep", &json!({}));
    for _ in 0..24 {
        let Some((rid, method, url, body)) = find_http_effect(&step) else {
            let next = call_ok(host, state, "syncStep", &json!({}));
            if find_http_effect(&next).is_none() {
                break;
            }
            step = next;
            continue;
        };
        if method == "POST" && url.ends_with("/documents/writer-projections/query") {
            step = deliver_http_json(host, state, rid, 200, projection);
        } else if method == "POST" && url.ends_with("/sync") {
            let committed: Vec<String> = body["outgoingUpdates"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|u| u["id"].as_str().map(str::to_owned))
                .collect();
            step = deliver_http_json(
                host,
                state,
                rid,
                200,
                &json!({
                    "documentId": DOC_ID, "commitLsn": "0/0", "commitLsnMode": "untracked",
                    "acceptedOutgoingUpdateIds": committed, "contentKeyBundles": [], "updates": [],
                    "pullPage": { "hasMore": false, "nextCursor": Value::Null, "throughUpdateCount": 0, "throughUpdateId": Value::Null },
                }),
            );
        } else if method == "POST" && url.ends_with("/blobs/stages/multipart") {
            trace.seen_steps.push("multipart_init");
            let part = &body["firstParts"].as_array().unwrap()[0];
            step = deliver_http_json(
                host,
                state,
                rid,
                200,
                &json!({
                    "stageId": "stage-1", "uploadId": "up-1", "organizationId": ORG_ID,
                    "byteLength": body["byteLength"], "sha256": body["sha256"],
                    "completed": false, "expiresAt": "2026-04-08T00:00:00.000Z",
                    "uploadedParts": [],
                    "partUploads": [{
                        "partNumber": part["partNumber"], "byteLength": part["byteLength"],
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
            trace.seen_steps.push("part_put");
            step = call_ok(
                host,
                state,
                "syncDeliverHttpResponse",
                &json!({
                    "requestId": rid, "status": 200,
                    "headers": [{ "name": "etag", "value": "\"etag-part-1\"" }], "bodyBase64": "",
                }),
            );
        } else if method == "POST" && url.contains("/attachment-bindings") {
            step = respond_attachment_bind(host, state, rid, &url, &body, &mut trace);
        } else if method == "GET" && url.ends_with(&format!("/documents/{DOC_ID}/attachments")) {
            trace.seen_steps.push("list_attachments");
            during_listing(state);
            step = deliver_http_json(host, state, rid, 200, &json!([]));
        } else {
            panic!("unexpected HTTP during attachment sync: {method} {url}");
        }
    }
    (trace, step)
}

#[test]
fn live_attachment_sync_uploads_binds_and_hydrates_over_encrypted_blob_store() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    let plaintext = b"Encrypted attachment bytes for live AttachmentSync!";
    let sha = seed_pending_attachment_doc(&host, &mut state, "local-att-1", plaintext, "blob-1");
    let (trace, step) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);

    for expected in ["multipart_init", "part_put", "bind", "list_attachments"] {
        assert!(
            trace.seen_steps.contains(&expected),
            "expected {expected} step, saw {:?}, last step={step}",
            trace.seen_steps
        );
    }

    let mut storage = HostStoragePort::new(&host);
    let projections = list_attachment_blob_projections(&mut storage, "local-att-1").unwrap();
    assert_eq!(projections.len(), 1);
    assert_eq!(
        projections[0].blob_id.as_deref(),
        Some(trace.expected_blob_id.as_str())
    );
    assert_eq!(projections[0].content_sha256, sha);
    assert_eq!(
        call_ok(&host, &mut state, "listDownloadHistory", &json!({}))["items"],
        json!([]),
        "uploading an attachment must never record it in completed download history"
    );
}

fn seed_removable_attachment_doc(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    slot_ids: &[&str],
) {
    let plaintext = b"Attachment to be removed via session edit";
    let sha = hex_lower(&sha256_bytes(plaintext));
    let _ = call_ok(
        host,
        state,
        "installBlobKey",
        &json!({ "blobKeyBase64": test_blob_key_b64(), "blobNamespace": "ns-attach-rm" }),
    );
    let _ = call_ok(
        host,
        state,
        "writeBlob",
        &json!({ "storageKey": "att-rm-1", "dataBase64": encode_canonical_base64(plaintext) }),
    );
    let attachments: Vec<Value> = slot_ids
        .iter()
        .map(|slot_id| {
            json!({
                "slotId": slot_id, "name": format!("{slot_id}.txt"), "mimeType": "text/plain",
                "byteLength": plaintext.len(), "contentSha256": sha,
            })
        })
        .collect();
    let projections: Vec<Value> = slot_ids
        .iter()
        .enumerate()
        .map(|(idx, slot_id)| {
            json!({
                "slotId": slot_id, "storageKey": "att-rm-1", "blobId": format!("blob-rm-{idx}"),
                "name": format!("{slot_id}.txt"), "mimeType": "text/plain",
                "byteLength": plaintext.len(), "contentSha256": sha,
            })
        })
        .collect();
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "appKind": "documents", "localId": "local-rm-1", "documentId": DOC_ID,
            "containerId": CTR_ID, "organizationId": ORG_ID, "documentKind": "note",
            "title": "Remove Attachment", "text": "Initial",
            "runtimePeerSeed": RUNTIME_SEED,
            "attachments": attachments,
            "attachmentProjections": projections,
        }),
    );
    let mut storage = HostStoragePort::new(host);
    let owned_slots: Vec<String> = slot_ids.iter().map(|s| (*s).to_owned()).collect();
    assert!(
        record_attachment_slots(
            &mut storage,
            "documents",
            "local-rm-1",
            DOC_ID,
            &owned_slots,
            "2026-04-07T00:00:00.000Z",
        )
        .unwrap()
    );
}

#[test]
fn session_remove_attachments_auto_enqueues_attachment_sync_for_detach() {
    let (host, mut state, actor) = setup_authed_engine(true);
    let fixture = build_doc_projection_fixture(&host, ORG_ID, CTR_ID, DOC_ID, &actor);
    seed_removable_attachment_doc(&host, &mut state, &["slot-rm", "slot-rm-deferred"]);

    let att_syncs = |st: &WasmEngineState| {
        st.sync
            .as_ref()
            .unwrap()
            .executor
            .as_ref()
            .unwrap()
            .stats()
            .attachment_syncs_run
    };
    let (_trace0, _) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);
    let att_syncs_before = att_syncs(&state);

    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({ "appKind": "documents", "localId": "local-rm-1", "runtimePeerSeed": RUNTIME_SEED }),
    );
    let snap = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "local-rm-1",
            "commitMode": "immediate",
            "edit": {
                "kind": "batch",
                "edits": [{ "kind": "removeAttachments", "slotIds": ["slot-rm"] }],
            },
        }),
    );
    assert_eq!(snap["persisted"], true);
    assert_eq!(snap["attachments"].as_array().unwrap().len(), 1);

    let (trace1, _) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);
    assert_eq!(
        att_syncs(&state),
        att_syncs_before + 1,
        "session removeAttachments must execute AttachmentSync"
    );
    assert!(
        trace1.seen_steps.contains(&"list_attachments"),
        "session removeAttachments must auto-enqueue AttachmentSync to detach removed slot, saw {:?}",
        trace1.seen_steps
    );

    // Also verify `deferRemoteSync` removeAttachments survives `closeDocumentSession`
    // and still triggers `AttachmentSync` on a later unrelated text edit!
    let deferred = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "local-rm-1",
            "commitMode": "deferRemoteSync",
            "edit": { "kind": "removeAttachments", "slotIds": ["slot-rm-deferred"] },
        }),
    );
    assert_eq!(deferred["persisted"], true);
    assert_eq!(deferred["attachments"].as_array().unwrap().len(), 0);
    assert!(find_http_effect(&call_ok(&host, &mut state, "syncStep", &json!({}))).is_none());
    let _ = call_ok(
        &host,
        &mut state,
        "closeDocumentSession",
        &json!({ "localId": "local-rm-1" }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({ "appKind": "documents", "localId": "local-rm-1", "runtimePeerSeed": RUNTIME_SEED }),
    );
    let att_before_edit = att_syncs(&state);
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({
            "localId": "local-rm-1",
            "commitMode": "immediate",
            "edit": { "kind": "setText", "text": "Unrelated edit after reopen" },
        }),
    );
    let (trace2, _) = drive_attachment_sync_http(&host, &mut state, &fixture.projection);
    assert_eq!(att_syncs(&state), att_before_edit + 1);
    assert!(
        trace2.seen_steps.contains(&"list_attachments"),
        "reopen + unrelated edit after deferRemoteSync removeAttachments must enqueue AttachmentSync, saw {:?}",
        trace2.seen_steps
    );
}

#[test]
fn live_attachment_sync_fails_closed_without_installed_blob_key() {
    let (host, mut state, _actor) = setup_authed_engine(true);
    // Deliberately do NOT call installBlobKey!
    let _ = call_ok(
        &host,
        &mut state,
        "syncRequestAttachmentSync",
        &json!({ "localId": "local-nokey", "documentId": DOC_ID }),
    );
    let step = call_ok(&host, &mut state, "syncStep", &json!({}));
    assert!(
        find_http_effect(&step).is_none(),
        "AttachmentSync must fail closed before issuing HTTP when no blob key is installed"
    );
    assert!(
        step["primaryAttention"].as_str().is_some(),
        "expected sync refusal attention without installed blob key, got {step}"
    );
    assert_eq!(
        state
            .sync
            .as_ref()
            .unwrap()
            .executor
            .as_ref()
            .unwrap()
            .stats()
            .attachment_syncs_run,
        0
    );
}

#[test]
fn large_attachment_sync_body_cap_allows_over_16_mib_while_json_cap_stays_16_mib() {
    use crate::sync_effects::{
        MAX_SYNC_HTTP_BLOB_BODY_BYTES, MAX_SYNC_HTTP_BODY_BYTES, decode_http_response,
    };
    assert_eq!(MAX_SYNC_HTTP_BODY_BYTES, 16 * 1024 * 1024);
    assert_eq!(MAX_SYNC_HTTP_BLOB_BODY_BYTES, 64 * 1024 * 1024);

    // A 17 MiB payload is rejected under the 16 MiB JSON cap, accepted under the 64 MiB blob cap.
    let big = vec![0xA5_u8; 17 * 1024 * 1024];
    let params = json!({
        "status": 200,
        "headers": [],
        "bodyBase64": encode_canonical_base64(&big),
    });
    assert!(
        decode_http_response(&params, MAX_SYNC_HTTP_BODY_BYTES).is_err(),
        "JSON lanes must still reject > 16 MiB responses"
    );
    let decoded = decode_http_response(&params, MAX_SYNC_HTTP_BLOB_BODY_BYTES)
        .expect("AttachmentSync lane must accept > 16 MiB blob responses up to 64 MiB");
    assert_eq!(decoded.body.len(), 17 * 1024 * 1024);
}
