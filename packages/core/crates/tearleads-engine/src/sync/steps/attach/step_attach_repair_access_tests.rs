//! Regression tests for unread write-group refresh during repair access-loss
//! handling, waiting-move held repair retention, and `attachmentRepair` WS hint
//! parsing/routing.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpHeader, HttpMethod, HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort,
    WebSocketFrame,
};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::document_runtime::{
    list_document_attachment_repairs_requested, mark_document_attachment_repair_requested,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;

use crate::admin::tests::admin_group_commit_fixtures::{
    ADMINS, Organization, SIGNED_AT as ORG_SIGNED_AT,
};
use crate::blobs::{BlobStorePort, MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::tests::sync_container_query_helpers::{
    encode_document_query_response, share_container_to,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, authed_mock_client, signer_keys_for, status_resp,
};
use crate::sync::tests::sync_realtime_tests::MockWs;

use super::repair_tests::{
    BROKEN_BINDING, BROKEN_BLOB, PAYLOAD, bind_ack_resp, broken_listing, dummy_summary,
    multipart_stage_resp, run_repair_pass, writable_repair_note,
};
use super::{CLOCK, replace_loro_slots};
use crate::sync::SyncError;
use crate::sync::attachments::MAX_DOCUMENT_VERSION_REFRESHES;
use crate::sync::hex_lower;
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, DOC, SIGNED_AT, content_key_bundle, document_projection, link_document,
};
use crate::sync::keys::content_key_signer_folder::FIRST_KEY;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine;
use crate::sync::steps::doc::step_doc_refused_group_tests::{LOCAL, policies_served};
use crate::sync::steps::repair::step_recipient_refresh_fixtures::{
    Folder, group_of, policy_answer,
};
use crate::sync::steps::repair::step_repair_stale_tests::lane_of;
use crate::sync::steps::step_http::run_step_machine_blocking_with_blobs;
use crate::sync::steps::step_machine_repair_tests::{
    seed_queued_doc, seed_typed_places_from_projection,
};
use crate::sync::transport::coordinator::{SyncEngine, SyncEngineConfig};
use crate::sync::transport::realtime::RealtimeController;

fn seed_group_repair_world() -> (
    Organization,
    DefaultSyncLaneExecutor,
    MemoryBlobStore,
    StringMap<Value>,
    Value,
    Value,
) {
    let (mut org, mut elsewhere) = (Organization::new(), Organization::new());
    let addition = elsewhere.bob.addition();
    let commit = elsewhere.author("add-bob", ADMINS, &addition).unwrap();
    elsewhere.apply(&commit);
    let now_policies = policies_served(&mut elsewhere);
    let admins = group_of(&mut org, ADMINS);

    let (alice, bob) = (org.alice.actor(), org.bob.actor());
    let bob_write = ContainerShareRecipient::User {
        target: &bob.target,
        access_level: "write",
    };
    let rng = &mut SplitMixRng(77);
    let group_write = ContainerShareRecipient::Group {
        policy: &admins,
        access_level: "write",
    };
    let folder0 = Folder::new(&alice, &bob_write, "ctr-team").current;
    // `folder1` grants Bob direct write alongside `ADMINS`, so initial check
    // passes without reading `ADMINS`.
    let (folder1, _) = share_container_to(rng, &folder0, &alice, &group_write, ORG_SIGNED_AT);
    let doc = link_document(rng, &folder1, &alice, &FIRST_KEY, None);
    let spec1 = BundleSpec {
        signer: &alice,
        epoch: 1,
        key: &FIRST_KEY,
        opening: &[&folder1],
        targets: &[&folder1],
    };
    let proj1 = document_projection(
        &doc,
        &[&folder1],
        &[&folder1],
        &content_key_bundle(rng, &doc, &spec1),
    );

    // `folder2` (one epoch after `folder1`) downgrades Bob's direct grant to
    // read, leaving unread `ADMINS` as his sole write grant.
    let bob_read = ContainerShareRecipient::User {
        target: &bob.target,
        access_level: "read",
    };
    let (folder2, _) = share_container_to(rng, &folder1, &alice, &bob_read, ORG_SIGNED_AT);
    let spec2 = BundleSpec {
        signer: &alice,
        epoch: 1,
        key: &FIRST_KEY,
        opening: &[&folder2],
        targets: &[&folder2],
    };
    let proj2 = document_projection(
        &doc,
        &[&folder2],
        &[&folder1, &folder2],
        &content_key_bundle(rng, &doc, &spec2),
    );

    seed_queued_doc(&mut org.storage, LOCAL, DOC, "seed-edit");
    seed_typed_places_from_projection(&mut org.storage, "documents", LOCAL, &proj1);
    let mut blobs = MemoryBlobStore::new();
    replace_loro_slots(&mut org.storage, LOCAL, &[("slot-1", PAYLOAD)]);
    blobs.write_blob("local-slot-1", PAYLOAD).unwrap();
    upsert_attachment_blob_projection(
        &mut org.storage,
        &AttachmentBlobProjectionRecord {
            local_id: LOCAL.to_owned(),
            slot_id: "slot-1".to_owned(),
            blob_id: Some(BROKEN_BLOB.to_owned()),
            storage_key: "local-slot-1".to_owned(),
            mime_type: Some("application/octet-stream".to_owned()),
            byte_length: i64::try_from(PAYLOAD.len()).unwrap(),
            content_sha256: hex_lower(&sha256_bytes(PAYLOAD)),
            updated_at: ORG_SIGNED_AT.to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    mark_document_attachment_repair_requested(&mut org.storage, "documents", LOCAL, ORG_SIGNED_AT)
        .unwrap();

    // `lane` knows Alice and Bob's keys, but has NOT read the `ADMINS` group policy.
    let mut lane = lane_of(&org.bob.actor());
    for (identity, key) in signer_keys_for(&[&alice, &bob]) {
        lane.register_trusted_signer_key(identity, key).unwrap();
    }
    (org, lane, blobs, now_policies, proj1, proj2)
}

#[test]
fn unread_write_group_on_stale_access_refresh_completes_repair() {
    let (mut org, mut lane, mut blobs, now_policies, proj1, proj2) = seed_group_repair_world();
    let mut proj_calls = 0usize;
    let mut bind_calls = 0usize;
    let mut group_reads = 0usize;
    let listing = status_resp(
        200,
        &json!({ "attachments": [dummy_summary("slot-1", BROKEN_BINDING, BROKEN_BLOB, true)] }),
    );
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if let Some(answer) = policy_answer(&now_policies, req) {
            group_reads += 1;
            return answer;
        }
        if req.url.ends_with("/documents/writer-projections/query") {
            proj_calls += 1;
            return encode_document_query_response(if proj_calls <= 2 { &proj1 } else { &proj2 });
        }
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return listing.clone();
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            return multipart_stage_resp(req);
        }
        if req.method == HttpMethod::Put && req.url.contains("repair-part") {
            return HttpResponse {
                status: 200,
                headers: vec![HttpHeader {
                    name: "etag".into(),
                    value: "\"etag-1\"".into(),
                }],
                body: Vec::new(),
            };
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            bind_calls += 1;
            if bind_calls == 1 {
                return status_resp(
                    409,
                    &json!({
                        "code": "attachment_access_state_stale",
                        "error": "stale access state"
                    }),
                );
            }
            return bind_ack_resp(req).2;
        }
        status_resp(404, &json!({ "error": format!("unexpected {}", req.url) }))
    });
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(0x6209);
    let mut held = HeldProjectionCitations::default();
    let mut machine = AttachmentSyncStepMachine::new(LOCAL, DOC).with_check_repair(true);
    run_step_machine_blocking_with_blobs(
        &mut lane,
        &mut org.storage,
        &mut blobs,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
        ORG_SIGNED_AT,
        |deps, incoming| machine.step(deps, incoming),
    )
    .unwrap();
    drop(http);

    assert!(group_reads >= 1, "unread write group must be refreshed");
    assert_eq!(bind_calls, 2, "repair must retry bind after group refresh");
    assert!(!machine.needs_repair_retry());
    assert_eq!(
        list_document_attachment_repairs_requested(&mut org.storage, "documents", 10).unwrap(),
        Vec::<(String, String)>::new()
    );
}

#[test]
fn repair_held_by_waiting_move_preserves_held_state_and_repair_retry() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    mark_document_attachment_repair_requested(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
        SIGNED_AT,
    )
    .unwrap();
    // Clear verified typed places so `outgoing_attachments` holds writes back.
    let _ = note
        .device
        .storage
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_typed_places" WHERE local_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(note.device.local_id.to_owned())],
        })
        .unwrap();

    let mut stage_posts = 0usize;
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(&proj);
        }
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return broken_listing();
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            stage_posts += 1;
            return multipart_stage_resp(req);
        }
        status_resp(404, &json!({ "error": format!("unexpected {}", req.url) }))
    });
    let mut client = authed_mock_client(&mut http, &CLOCK);
    let mut rng = SplitMixRng(0x4E1D);
    let mut held = HeldProjectionCitations::default();
    let mut machine =
        AttachmentSyncStepMachine::new(note.device.local_id, DOC).with_check_repair(true);
    run_step_machine_blocking_with_blobs(
        &mut note.device.exec,
        &mut note.device.storage,
        &mut blobs,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
        SIGNED_AT,
        |deps, incoming| machine.step(deps, incoming),
    )
    .unwrap();
    drop(http);

    assert_eq!(stage_posts, 0);
    assert!(machine.is_held(), "held repair must mark machine is_held()");
    assert!(
        machine.needs_repair_retry(),
        "held repair must preserve check_repair for resume after move"
    );
    assert_eq!(
        list_document_attachment_repairs_requested(&mut note.device.storage, "documents", 10)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn ws_attachment_repair_hint_wakes_known_doc_and_crawls_unknown_doc() {
    let (mut note, _wf, _proj, _blobs) = writable_repair_note();
    let mut engine = SyncEngine::new(SyncEngineConfig {
        api_origin: "https://api.tearleads.test".to_owned(),
        app_kind: "documents".to_owned(),
        user_id: note.device.exec.author().signer_user_id.clone(),
        device_id: note.device.exec.author().signer_device_id.clone(),
    });
    let mut rt = RealtimeController::new();
    let mut ws = MockWs::new();

    // 1. Omitted or false `attachmentRepair` must NOT arm a repair check.
    for payload in [
        json!({ "type": "document_update_created", "documentId": DOC, "containerIds": ["ctr-1"] }),
        json!({ "type": "document_update_created", "documentId": DOC, "containerIds": ["ctr-1"], "attachmentRepair": false }),
    ] {
        let fx = rt
            .on_ws_frame(
                &mut ws,
                &WebSocketFrame::Text(payload.to_string()),
                &[],
                true,
            )
            .unwrap();
        assert!(fx.repair_attachment_document_ids.is_empty());
        engine
            .apply_post_sync_realtime_effects(&mut note.device.storage, "documents", &fx)
            .unwrap();
        assert!(!engine.has_attachment_repair_check(DOC));
    }

    // 2. `attachmentRepair: true` for a known document arms check & queues `AttachmentSync`.
    let known_frame = json!({
        "type": "document_update_created",
        "documentId": DOC,
        "containerIds": ["ctr-1"],
        "attachmentRepair": true,
    });
    let fx_known = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(known_frame.to_string()),
            &[],
            true,
        )
        .unwrap();
    assert_eq!(fx_known.repair_attachment_document_ids.len(), 1);
    assert!(fx_known.repair_attachment_document_ids.contains(DOC));
    engine
        .apply_post_sync_realtime_effects(&mut note.device.storage, "documents", &fx_known)
        .unwrap();
    assert!(engine.has_attachment_repair_check(DOC));
    assert!(
        format!("{:?}", engine.scheduler()).contains(&format!("document_id: \"{DOC}\"")),
        "known repair hint must enqueue AttachmentSync"
    );

    // 3. `attachmentRepair: true` for an unknown document falls back to container crawl.
    let unknown_frame = json!({
        "type": "document_update_created",
        "documentId": "doc-unknown",
        "containerIds": ["ctr-unknown"],
        "attachmentRepair": true,
    });
    let fx_unknown = rt
        .on_ws_frame(
            &mut ws,
            &WebSocketFrame::Text(unknown_frame.to_string()),
            &[],
            true,
        )
        .unwrap();
    engine
        .apply_post_sync_realtime_effects(&mut note.device.storage, "documents", &fx_unknown)
        .unwrap();
    assert!(!engine.has_attachment_repair_check("doc-unknown"));
    assert!(
        format!("{:?}", engine.scheduler()).contains("ctr-unknown"),
        "unknown repair hint must enqueue container document lane crawl"
    );
}

fn doc_changed_409_resp() -> HttpResponse {
    status_resp(
        409,
        &json!({
            "code": "attachment_document_changed",
            "error": "Document changed before bind"
        }),
    )
}

fn empty_doc_sync_ok_resp() -> HttpResponse {
    status_resp(
        200,
        &json!({
            "documentId": DOC,
            "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": [], "contentKeyBundles": [], "updates": [],
            "pullPage": { "hasMore": false, "nextCursor": Value::Null, "throughUpdateCount": 0, "throughUpdateId": Value::Null },
        }),
    )
}

#[test]
fn attachment_document_changed_requeues_repair_and_completes_after_doc_sync() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    let mut events: Vec<&'static str> = Vec::new();
    let mut doc_syncs = 0usize;
    let run = run_repair_pass(&mut note, &mut blobs, &proj, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return Some(broken_listing());
        }
        if req.url.ends_with("/blobs/stages/multipart") {
            events.push("stage");
            return None;
        }
        if req.url.ends_with(&format!("/documents/{DOC}/sync")) {
            doc_syncs += 1;
            events.push("doc_sync");
            return Some(empty_doc_sync_ok_resp());
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            if doc_syncs == 0 {
                events.push("bind_409");
                return Some(doc_changed_409_resp());
            }
            events.push("bind_ok");
        }
        None
    });
    run.result.unwrap();
    assert_eq!(
        events,
        vec!["stage", "bind_409", "doc_sync", "stage", "bind_ok"]
    );
    assert_eq!(run.stage_posts, 2);
    assert_eq!(run.bind_posts, 1);
}

#[test]
fn persistent_attachment_document_changed_stops_at_refresh_limit_and_preserves_retry() {
    let (mut note, _wf, proj, mut blobs) = writable_repair_note();
    mark_document_attachment_repair_requested(
        &mut note.device.storage,
        "documents",
        note.device.local_id,
        SIGNED_AT,
    )
    .unwrap();
    let mut doc_syncs = 0usize;
    let run = run_repair_pass(&mut note, &mut blobs, &proj, |req| {
        if req.url.ends_with(&format!("/documents/{DOC}/attachments")) {
            return Some(broken_listing());
        }
        if req.url.ends_with(&format!("/documents/{DOC}/sync")) {
            doc_syncs += 1;
            return Some(empty_doc_sync_ok_resp());
        }
        if req.method == HttpMethod::Post && req.url.ends_with("/attachment-bindings") {
            return Some(doc_changed_409_resp());
        }
        None
    });
    assert!(matches!(
        run.result,
        Err(SyncError::HttpStatus(ref h))
            if h.status == 409 && h.code.as_deref() == Some("attachment_document_changed")
    ));
    let cap = usize::try_from(MAX_DOCUMENT_VERSION_REFRESHES).unwrap();
    assert_eq!(doc_syncs, cap);
    assert_eq!(run.stage_posts, cap + 1);
    assert!(
        run.needs_retry,
        "refresh exhaustion under edit contention must stay retryable"
    );
    assert_eq!(
        list_document_attachment_repairs_requested(&mut note.device.storage, "documents", 10)
            .unwrap()
            .len(),
        1
    );
}
