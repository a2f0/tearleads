//! Round-13 regression tests for:
//! 1. Re-seeding an owner self-contact after `409` adoption + `503` before the
//!    first successful sync (`document_id: Some`, `last_commit_lsn: None`,
//!    `committed_version: None`) preserves offline customizations.
//! 2. Adopting a remote seeded document on `409` whose remote copy removed a
//!    seeded photo prunes the orphaned `PendingAttachmentRecord` and detaches
//!    its `AttachmentBlobProjectionRecord`, while handling slots already bound
//!    on the server (`GET /documents/{id}/attachments`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::documents::get_document;
use tearleads_engine::crdt::document_shape::{
    RawFieldValue, list_document_attachments, list_document_rows, read_raw_structured_fields,
};

use crate::host_bridge::HostStoragePort;
use crate::tests_live_sync::RUNTIME_SEED;
use crate::tests_live_sync_fixtures::call_ok;

use super::pump_until_idle;
use super::reconcile_409::{RUNTIME_SEED_B, load_doc};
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
