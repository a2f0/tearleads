//! Round-13 regression tests for:
//! 1. Re-seeding an owner self-contact after `409` adoption + `503` before the
//!    first successful sync (`document_id: Some`, `last_commit_lsn: None`,
//!    `committed_version: None`) preserves offline customizations.
//! 2. Adopting a remote seeded document on `409` whose remote copy removed a
//!    seeded photo prunes the orphaned `PendingAttachmentRecord` and detaches
//!    its `AttachmentBlobProjectionRecord`, while handling slots already bound
//!    on the server (`GET /documents/{id}/attachments`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::documents::get_document;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::crdt::document_shape::{
    RawFieldValue, list_document_attachments, list_document_rows, read_raw_structured_fields,
};
use tearleads_engine::seed::deterministic::seed_folder_id;

use crate::host_bridge::HostStoragePort;
use crate::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID};
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_mutations::ROOT_ID;

use super::cases::pack_seed_assets_with_files;
use super::pump_until_idle;
use super::reconcile_409::{RUNTIME_SEED_B, TwoSeededDevices, load_doc};
use super::reconcile_409_owner::{OwnerTwoDeviceHarness, edit_open_doc};

#[test]
fn owner_reseed_after_409_adopt_and_503_before_first_sync_preserves_edits() {
    let mut env = OwnerTwoDeviceHarness::new();
    // Device A seeds v2 (with Home + Mobile rows), customizes firstName, and uploads it.
    let _ = env.seed_a("maya@v2.example", true);
    edit_open_doc(
        &env.host_a,
        &mut env.state_a,
        &env.self_local,
        RUNTIME_SEED,
        &json!({ "kind": "patchFields", "patch": { "firstName": "Maya-A" } }),
    );
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    assert!(env.server.created_docs.contains(&env.owner_doc_id));

    // Device B pure-seeds v1 (`seed-init:`), hits 409 adoption followed immediately
    // by 503 BEFORE any sync commit lands.
    let _ = env.seed_b("maya@v1.example", false);
    env.server
        .fail_next_doc_sync_any
        .insert(env.owner_doc_id.clone(), 503);
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);

    // Confirm Device B is in the exact post-409, pre-first-sync state:
    // document_id = Some(...), last_commit_lsn = None, committed_version = None.
    let mid = get_document(
        &mut HostStoragePort::new(&env.host_b),
        "documents",
        &env.self_local,
    )
    .unwrap()
    .expect("owner row");
    assert_eq!(mid.document_id.as_deref(), Some(env.owner_doc_id.as_str()));
    assert_eq!(mid.last_commit_lsn, None);
    assert_eq!(mid.committed_version, None);

    // Edit offline (clear `company`, add `bio`) and re-seed with changed v2 dataset
    // while still never-synced. Without using the shared never-synced predicate in
    // `runner_local_owner.rs`, re-seeding compacts a `+owner-seed` checkpoint and
    // appends `local:` instead of `seed-owner:`, skipping reconcile and pushing
    // duplicate Home rows on retry.
    edit_open_doc(
        &env.host_b,
        &mut env.state_b,
        &env.self_local,
        RUNTIME_SEED_B,
        &json!({ "kind": "patchFields", "patch": { "company": null, "bio": "After 409 adopt" } }),
    );
    let _ = env.seed_b("maya@v2.example", true);

    // Retry sync and pull onto Device A.
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "syncRequestCrawl",
        &json!({ "resetBackoff": true }),
    );
    env.sync_b_and_pull_a();

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        let doc = load_doc(host, &env.self_local);
        let fields = read_raw_structured_fields(&doc);
        assert_eq!(
            fields.get("firstName"),
            Some(&RawFieldValue::String("Maya-A".to_owned())),
            "{label} lost Device A's customization after B's adopt->503->reseed: {fields:?}"
        );
        assert_eq!(
            fields.get("bio"),
            Some(&RawFieldValue::String("After 409 adopt".to_owned())),
            "{label} lost Device B's edit after adopt->503->reseed: {fields:?}"
        );
        assert_eq!(
            fields.get("company"),
            None,
            "{label} restored cleared company field: {fields:?}"
        );
        let rows = list_document_rows(&doc);
        let home_count = rows
            .iter()
            .filter(|r| r.fields.get("value").map(String::as_str) == Some("555-0100"))
            .count();
        assert_eq!(home_count, 1, "{label} duplicated Home row: {rows:?}");
    }
}

#[test]
fn adopted_seed_409_prunes_pending_attachments_and_detaches_blobs_removed_remotely() {
    let mut env = OwnerTwoDeviceHarness::new();
    // Device A seeds owner contact with portrait + photo-1.jpg and uploads both.
    let _ = env.seed_a("maya@v1.example", true);
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    let extra_slot = list_document_attachments(&load_doc(&env.host_a, &env.self_local))
        .into_iter()
        .find(|a| a.slot_id != "contact-photos:portrait")
        .unwrap()
        .slot_id;
    assert!(
        env.server
            .docs
            .get(&env.owner_doc_id)
            .unwrap()
            .attachments
            .contains_key("contact-photos:portrait"),
        "server must record Device A's portrait binding"
    );

    // Device A removes photo-1.jpg and syncs that removal to server.
    edit_open_doc(
        &env.host_a,
        &mut env.state_a,
        &env.self_local,
        RUNTIME_SEED,
        &json!({ "kind": "removeAttachments", "slotIds": [extra_slot] }),
    );
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    let binds_before_b = env.server.bound_attachments.len();

    // Device B seeds the same dataset offline (queuing pending uploads for BOTH
    // portrait and photo-1.jpg), then hits 409 and adopts Device A's history.
    let _ = env.seed_b("maya@v1.example", true);
    assert_eq!(
        list_pending_attachments(&mut HostStoragePort::new(&env.host_b), &env.self_local)
            .unwrap()
            .len(),
        2
    );
    env.sync_b_and_pull_a();

    // photo-1.jpg's pending upload must be pruned and its local blob projection detached.
    assert_eq!(
        list_pending_attachments(&mut HostStoragePort::new(&env.host_b), &env.self_local)
            .unwrap()
            .len(),
        0,
        "adopted 409 must prune pending attachments for slots absent from remote doc"
    );
    let projs =
        list_attachment_blob_projections(&mut HostStoragePort::new(&env.host_b), &env.self_local)
            .unwrap();
    let removed_proj = projs
        .iter()
        .find(|p| p.slot_id == extra_slot)
        .expect("removed photo projection row");
    assert!(
        removed_proj.detached_at.is_some(),
        "removed photo blob projection must be marked detached_at: {removed_proj:?}"
    );
    assert!(
        !env.server.bound_attachments[binds_before_b..]
            .iter()
            .any(|(d, s)| d == &env.owner_doc_id && s == &extra_slot),
        "Device B must not re-upload remotely removed photo slot"
    );
}

fn todo_additions_assets() -> Value {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [{ "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } }],
        "groups": [{ "name": "Editors", "members": ["rosa"] }],
        "folders": [{
            "name": "Shared",
            "grants": [{ "group": "Editors", "access": "write" }],
            "notes": [],
            "files": [{
                "kind": "todo_list",
                "fields": { "listName": "Errands" },
                "attachments": [],
                "rows": [{ "text": "Buy milk", "priority": "high", "dueOffsetDays": "2", "order": "1" }],
                "additions": [{
                    "author": "rosa",
                    "fields": { "notes": "Added by Rosa", "category": "Household" },
                    "rows": [
                        { "text": "Pick up mail", "priority": "low", "dueOffsetDays": "4", "order": "2" },
                        { "text": "Water plants", "priority": "low", "dueOffsetDays": "5", "order": "3" }
                    ]
                }]
            }]
        }]
    })
    .to_string();
    pack_seed_assets_with_files(&seed_json, &[])
}

#[test]
fn untouched_seed_add_tail_does_not_overwrite_or_resurrect_remote_edits_on_409() {
    let mut env = TwoSeededDevices::new_with_assets(todo_additions_assets(), true, false, 151);
    let (todo_local, todo_doc_id) = env.doc_ids("folder/0/file/0");

    // Device A edits one addition row, deletes the other, edits one addition field,
    // and clears the second addition field, then syncs to the server.
    let a_rows = list_document_rows(&load_doc(&env.host_a, &todo_local));
    let mail_row_id = a_rows
        .iter()
        .find(|r| r.fields.get("text").map(String::as_str) == Some("Pick up mail"))
        .unwrap()
        .id
        .clone();
    let plants_row_id = a_rows
        .iter()
        .find(|r| r.fields.get("text").map(String::as_str) == Some("Water plants"))
        .unwrap()
        .id
        .clone();
    edit_open_doc(
        &env.host_a,
        &mut env.state_a,
        &todo_local,
        RUNTIME_SEED,
        &json!({
            "kind": "batch",
            "edits": [
                { "kind": "patchFields", "patch": { "notes": "Device A edited", "category": null } },
                { "kind": "upsertRow", "rowId": mail_row_id, "fields": { "text": "Mail picked up", "priority": "done" }, "replaceAllFields": false },
                { "kind": "deleteRow", "rowId": plants_row_id },
            ]
        }),
    );
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    // Device B makes an UNRELATED offline edit BEFORE applying member additions,
    // so `seed-add:` lands as an uncompacted tail row outside `cp`.
    edit_open_doc(
        &env.host_b,
        &mut env.state_b,
        &todo_local,
        RUNTIME_SEED_B,
        &json!({
            "kind": "upsertRow",
            "rowId": "user-row-b",
            "fields": { "text": "Device B task", "order": "9" },
            "replaceAllFields": true,
        }),
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "seedLocalContinuity",
        &json!({
            "organizationId": ORG_ID, "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(&env.signing_sk),
            "referenceDate": "2026-04-02", "applyMemberAdditions": true,
            "runtimePeerSeed": RUNTIME_SEED_B, "assets": env.assets,
        }),
    );

    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[(&todo_local, &todo_doc_id)]);

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        let doc = load_doc(host, &todo_local);
        let fields = read_raw_structured_fields(&doc);
        assert_eq!(
            fields.get("notes"),
            Some(&RawFieldValue::String("Device A edited".to_owned())),
            "{label} overwrote Device A's edited addition field: {fields:?}"
        );
        assert_eq!(
            fields.get("category"),
            None,
            "{label} resurrected Device A's cleared addition field: {fields:?}"
        );
        let rows = list_document_rows(&doc);
        let mail = rows
            .iter()
            .find(|r| r.id == mail_row_id)
            .expect("mail row present");
        assert_eq!(
            mail.fields.get("text").map(String::as_str),
            Some("Mail picked up"),
            "{label} overwrote Device A's edited addition row: {mail:?}"
        );
        assert!(
            !rows.iter().any(|r| r.id == plants_row_id),
            "{label} resurrected Device A's deleted addition row: {rows:?}"
        );
        assert!(
            rows.iter().any(|r| r.id == "user-row-b"),
            "{label} lost Device B's unrelated offline row: {rows:?}"
        );
    }
}

#[test]
fn dirty_stage_only_row_edit_survives_409_seed_reconcile_and_flushes() {
    let mut env = TwoSeededDevices::new(false, false, 152);
    let (todo_local, todo_doc_id) = env.doc_ids("folder/0/file/0");
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    // Device B opens a live session and stages (without flushing) an edit to a
    // nested seeded row whose ContainerID will be replaced during 409 reconcile.
    let seeded_row_id = list_document_rows(&load_doc(&env.host_b, &todo_local))
        .remove(0)
        .id;
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "openDocumentSession",
        &json!({ "appKind": "documents", "localId": todo_local, "runtimePeerSeed": RUNTIME_SEED_B }),
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "applyDocumentSessionEdit",
        &json!({
            "localId": todo_local,
            "commitMode": "stageOnly",
            "edit": {
                "kind": "upsertRow",
                "rowId": seeded_row_id,
                "fields": { "text": "Staged oat milk" },
                "replaceAllFields": false,
            }
        }),
    );

    // 409 adoption + seed reconcile replaces durable history under the dirty session.
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);

    // Flushing the dirty session must succeed (never fail with "no container") and sync.
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "applyDocumentSessionEdit",
        &json!({
            "localId": todo_local,
            "commitMode": "immediate",
            "edit": { "kind": "batch", "edits": [] }
        }),
    );
    pump_until_idle(&env.host_b, &mut env.state_b, &mut env.server);
    env.pull_on_a(&[(&todo_local, &todo_doc_id)]);

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        let rows = list_document_rows(&load_doc(host, &todo_local));
        assert_eq!(
            rows.iter()
                .find(|r| r.id == seeded_row_id)
                .and_then(|r| r.fields.get("text"))
                .map(String::as_str),
            Some("Staged oat milk"),
            "{label} lost stageOnly edit across 409 reconcile: {rows:?}"
        );
    }
}

#[test]
fn unsynced_non_owner_seeded_doc_moved_away_and_back_verifies() {
    let mut env = TwoSeededDevices::new(false, false, 153);
    let (todo_local, _) = env.doc_ids("folder/0/file/0");
    let shared_folder = seed_folder_id(&env.signing_sk, ROOT_ID, "Shared").unwrap();

    // Relink the unsynced todo doc to ROOT_ID, then back to Shared (leaving
    // `document_container_projection` empty for a single-link unsynced doc).
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "relinkDocument",
        &json!({
            "localId": todo_local,
            "sourceContainerId": shared_folder,
            "targetContainerId": ROOT_ID,
        }),
    );
    let _ = call_ok(
        &env.host_b,
        &mut env.state_b,
        "relinkDocument",
        &json!({
            "localId": todo_local,
            "sourceContainerId": ROOT_ID,
            "targetContainerId": shared_folder,
        }),
    );
    let verify = call_ok(
        &env.host_b,
        &mut env.state_b,
        "seedVerifyLocal",
        &json!({
            "rootId": ROOT_ID, "writerUserId": USER_ID,
            "signingPrivateKeyBase64": encode_canonical_base64(&env.signing_sk),
            "verifyFoldersReferenceDate": "2026-04-02",
            "expectMemberAdditions": false, "assets": env.assets,
        }),
    );
    assert_eq!(
        verify["verified"], true,
        "verify after round-trip move: {verify}"
    );
}
