//! Two-device 409 regression tests for owner `"You"` self-contact seeding:
//! 1. App-bootstrapped `"You"` customized offline BEFORE `seed-owner:` #1,
//!    edited BETWEEN two `seed-owner:` merges (v1 -> edit -> v2), AND edited
//!    AFTER `seed-owner:` #2.
//! 2. Pure-seeded (`seed-init:`) `"You"` with offline field clear, row delete,
//!    photo removal, and concurrent per-field edit on a shared row BEFORE
//!    re-seeding v2 (`seed-owner:`), plus an edit after `seed-owner:`.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, PendingAttachmentRecord, upsert_attachment_blob_projection,
    upsert_pending_attachment,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_engine::blobs::BlobStorePort as _;
use tearleads_engine::crdt::document_shape::{
    RawFieldValue, list_document_attachments, list_document_rows, read_raw_structured_fields,
};
use tearleads_engine::seed::deterministic::derive_stable_document_id;
use tearleads_engine::sync::attachments::seed_file_key;
use tearleads_proto::engine::v1::{SeedLocalContinuityRequest, SeedLocalContinuityResponse};

use crate::auth::tests_remote_auth_parse::sample_open_root_identity;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture, projection_batch,
};
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::remote::seed::tests_seed_local::{
    install_blob_key, seed_local_continuity_proto, seed_local_continuity_req,
};
use crate::remote::tests_mutations::{ROOT_ID, upsert_root};
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine};
use crate::sync::tests_live_sync_fixtures::{LiveActor, call_ok};
use crate::test_host::NativeCallbackHost;

use super::cases::pack_seed_assets_with_files;
use super::mock_server::SeedSyncServer;
use super::reconcile_409::{RUNTIME_SEED_B, load_doc};
use super::{pump_until_idle, sha256_hex};

pub(super) fn owner_seed_assets(email: &str, include_extra_photo_and_row: bool) -> Value {
    let rows = if include_extra_photo_and_row {
        json!([
            { "recordType": "phone", "label": "Home", "value": "555-0100" },
            { "recordType": "phone", "label": "Mobile", "value": "555-0200" }
        ])
    } else {
        json!([{ "recordType": "phone", "label": "Home", "value": "555-0100" }])
    };
    let photos = if include_extra_photo_and_row {
        json!([{ "file": "photo-1.jpg", "mimeType": "image/jpeg" }])
    } else {
        json!([])
    };
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "owner": {
            "id": "maya-reyes",
            "avatar": { "file": "maya.png", "mimeType": "image/png" },
            "photos": photos,
            "fields": {
                "firstName": "Maya", "lastName": "Reyes",
                "email": email, "company": "Acme"
            },
            "rows": rows
        }
    })
    .to_string();
    let mut files: Vec<(&str, &[u8])> = vec![("tearleads/maya.png", b"\x89PNG\x01\x02\x03\x04")];
    if include_extra_photo_and_row {
        files.push(("tearleads/photo-1.jpg", b"\xFF\xD8\xFF\xE0PHOTO1"));
    }
    pack_seed_assets_with_files(&seed_json, &files)
}

pub(super) struct OwnerTwoDeviceHarness {
    pub(super) host_a: NativeCallbackHost,
    pub(super) state_a: WasmEngineState,
    pub(super) host_b: NativeCallbackHost,
    pub(super) state_b: WasmEngineState,
    pub(super) actor: LiveActor,
    pub(super) server: SeedSyncServer,
    pub(super) self_local: String,
    pub(super) owner_doc_id: String,
}

impl OwnerTwoDeviceHarness {
    pub(super) fn new() -> Self {
        let (host_a, mut state_a, actor) = setup_authed_engine(true);
        let (host_b, mut state_b, _) = setup_authed_engine(true);
        let _ = call_ok(
            &host_b,
            &mut state_b,
            "syncInstallCredentials",
            &actor.credentials_json(RUNTIME_SEED_B),
        );
        install_blob_key(&host_a, &mut state_a, true);
        install_blob_key(&host_b, &mut state_b, true);
        upsert_root(&host_a, &mut state_a);
        upsert_root(&host_b, &mut state_b);

        let open_id_a = sample_open_root_identity();
        let self_local = format!("self_contact_v1_{}", open_id_a.signing_fingerprint());
        let owner_doc_id = derive_stable_document_id(&self_local);
        state_a.open_root_identity = Some(open_id_a);
        state_b.open_root_identity = Some(sample_open_root_identity());

        let mut server = SeedSyncServer::new();
        let mut rng = HostRng::new(&host_a);
        let root_fix = build_container_fixture(&mut rng, ORG_ID, ROOT_ID, &actor);
        server.register_container_from_batch(&projection_batch(ORG_ID, &[&root_fix]));

        Self {
            host_a,
            state_a,
            host_b,
            state_b,
            actor,
            server,
            self_local,
            owner_doc_id,
        }
    }

    pub(super) fn seed_req(&self, assets: &Value) -> SeedLocalContinuityRequest {
        seed_local_continuity_req(
            ORG_ID,
            ROOT_ID,
            USER_ID,
            &self.actor.author.signer_secret_key,
            assets,
        )
    }

    pub(super) fn seed_a(
        &mut self,
        email: &str,
        include_extra: bool,
    ) -> SeedLocalContinuityResponse {
        let req = self.seed_req(&owner_seed_assets(email, include_extra));
        seed_local_continuity_proto(&self.host_a, &mut self.state_a, &req).unwrap()
    }

    pub(super) fn seed_b(
        &mut self,
        email: &str,
        include_extra: bool,
    ) -> SeedLocalContinuityResponse {
        let req = self.seed_req(&owner_seed_assets(email, include_extra));
        seed_local_continuity_proto(&self.host_b, &mut self.state_b, &req).unwrap()
    }

    pub(super) fn sync_b_and_pull_a(&mut self) {
        pump_until_idle(&self.host_b, &mut self.state_b, &mut self.server);
        assert!(
            self.server
                .doc_create_conflicts
                .contains(&self.owner_doc_id),
            "Device B must hit 409 on owner self-contact"
        );
        let _ = call_ok(
            &self.host_a,
            &mut self.state_a,
            "syncRequestDocumentSync",
            &json!({ "localId": self.self_local, "documentId": self.owner_doc_id }),
        );
        pump_until_idle(&self.host_a, &mut self.state_a, &mut self.server);
        assert_eq!(
            list_queued_history_updates(
                &mut HostStoragePort::new(&self.host_b),
                "documents",
                &self.self_local
            )
            .unwrap()
            .len(),
            0
        );
    }
}

pub(super) fn edit_open_doc(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    peer_seed: &str,
    edit: &Value,
) {
    let _ = call_ok(
        host,
        state,
        "openDocumentSession",
        &json!({ "localId": local_id, "runtimePeerSeed": peer_seed, "userId": USER_ID }),
    );
    let _ = call_ok(
        host,
        state,
        "applyDocumentSessionEdit",
        &json!({ "localId": local_id, "commitMode": "immediate", "edit": edit }),
    );
    let _ = call_ok(
        host,
        state,
        "closeDocumentSession",
        &json!({ "localId": local_id }),
    );
}

pub(super) fn customize_bootstrapped_you_on_b(
    host_b: &NativeCallbackHost,
    state_b: &mut WasmEngineState,
    contacts_id: &str,
    owner_local: &str,
    custom_slot: &str,
) {
    let _ = call_ok(
        host_b,
        state_b,
        "upsertContainer",
        &json!({
            "id": contacts_id, "organizationId": ORG_ID, "parentId": ROOT_ID,
            "displayName": "Contacts", "effectiveAccessLevel": "admin",
            "serverCreatedAt": "2026-04-07T00:00:00.000Z",
        }),
    );
    let _ = call_ok(
        host_b,
        state_b,
        "openDocumentSession",
        &json!({
            "localId": owner_local, "runtimePeerSeed": RUNTIME_SEED_B, "userId": USER_ID,
            "containerId": contacts_id, "organizationId": ORG_ID, "documentKind": "contact",
            "createIfMissing": true, "deferInitialUpdate": true,
            "initialFields": { "firstName": "You", "isSelf": "1" },
        }),
    );
    let sha = sha256_hex(b"ALEXJPEG");
    let _ = call_ok(
        host_b,
        state_b,
        "applyDocumentSessionEdit",
        &json!({
            "localId": owner_local,
            "commitMode": "immediate",
            "edit": {
                "kind": "batch",
                "edits": [
                    { "kind": "patchFields", "patch": { "firstName": "Alex", "jobTitle": "Engineer" } },
                    { "kind": "upsertRow", "rowId": "row-custom-work", "fields": { "recordType": "phone", "label": "Work", "value": "555-0199" } },
                    { "kind": "addAttachments", "attachments": [{ "slotId": custom_slot, "name": "alex.jpg", "mimeType": "image/jpeg", "byteLength": 8, "contentSha256": sha }] },
                ],
            },
        }),
    );
    let _ = call_ok(
        host_b,
        state_b,
        "closeDocumentSession",
        &json!({ "localId": owner_local }),
    );
    let storage_key = seed_file_key(&sha);
    state_b
        .resolve_blob_encryption_raw(None)
        .unwrap()
        .open_store(host_b)
        .unwrap()
        .write_blob(&storage_key, b"ALEXJPEG")
        .unwrap();
    let mut storage = HostStoragePort::new(host_b);
    upsert_attachment_blob_projection(
        &mut storage,
        &AttachmentBlobProjectionRecord {
            local_id: owner_local.to_owned(),
            slot_id: custom_slot.to_owned(),
            blob_id: None,
            storage_key: storage_key.clone(),
            mime_type: Some("image/jpeg".to_owned()),
            byte_length: 8,
            content_sha256: sha.clone(),
            updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
            detached_at: None,
        },
    )
    .unwrap();
    upsert_pending_attachment(
        &mut storage,
        &PendingAttachmentRecord {
            local_id: owner_local.to_owned(),
            slot_id: custom_slot.to_owned(),
            name: "alex.jpg".to_owned(),
            mime_type: Some("image/jpeg".to_owned()),
            storage_key,
            byte_length: 8,
            content_sha256: sha,
            created_at: "2026-04-07T00:00:00.000Z".to_owned(),
            requeued: false,
            upload: None,
        },
    )
    .unwrap();
}

#[test]
fn owner_self_contact_bootstrapped_pre_between_and_post_merge_edits_survive_409() {
    let mut env = OwnerTwoDeviceHarness::new();
    // Device A seeds v2 and uploads it.
    let seeded_a = env.seed_a("maya@v2.example", false);
    let contacts_id = seeded_a.contacts_container_id;
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);
    assert!(env.server.created_docs.contains(&env.owner_doc_id));

    // Device B customizes bootstrapped "You" BEFORE merge #1, edits BETWEEN merge #1 (v1)
    // and merge #2 (v2), and edits AFTER merge #2 (v2).
    let custom_slot = "contact-photos:custom-alex";
    customize_bootstrapped_you_on_b(
        &env.host_b,
        &mut env.state_b,
        &contacts_id,
        &env.self_local,
        custom_slot,
    );
    let _ = env.seed_b("maya@v1.example", false);
    edit_open_doc(
        &env.host_b,
        &mut env.state_b,
        &env.self_local,
        RUNTIME_SEED_B,
        &json!({ "kind": "patchFields", "patch": { "bio": "Between merges" } }),
    );
    let _ = env.seed_b("maya@v2.example", false);
    edit_open_doc(
        &env.host_b,
        &mut env.state_b,
        &env.self_local,
        RUNTIME_SEED_B,
        &json!({ "kind": "patchFields", "patch": { "nickname": "Al" } }),
    );
    env.sync_b_and_pull_a();

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        let doc = load_doc(host, &env.self_local);
        let fields = read_raw_structured_fields(&doc);
        for (k, want) in [
            ("firstName", "Alex"),
            ("jobTitle", "Engineer"),
            ("bio", "Between merges"),
            ("nickname", "Al"),
            ("lastName", "Reyes"),
            ("email", "maya@v2.example"),
        ] {
            assert_eq!(
                fields.get(k),
                Some(&RawFieldValue::String(want.to_owned())),
                "{label} field {k} mismatch: {fields:?}"
            );
        }
        let rows = list_document_rows(&doc);
        assert!(
            rows.iter().any(|r| r.id == "row-custom-work"
                && r.fields.get("value").map(String::as_str) == Some("555-0199")),
            "{label} lost pre-seed custom row: {rows:?}"
        );
        assert!(
            rows.iter()
                .any(|r| r.fields.get("value").map(String::as_str) == Some("555-0100")),
            "{label} missing seeded owner row: {rows:?}"
        );
        let atts = list_document_attachments(&doc);
        assert!(atts.iter().any(|a| a.slot_id == custom_slot), "{label}");
        assert!(
            atts.iter().any(|a| a.slot_id == "contact-photos:portrait"),
            "{label}"
        );
    }
    assert!(
        env.server
            .bound_attachments
            .contains(&(env.owner_doc_id.clone(), custom_slot.to_owned())),
        "pre-seed custom photo must upload and bind: {:?}",
        env.server.bound_attachments
    );
}

#[test]
fn seeded_owner_remerge_preserves_deletions_and_per_field_row_edits_on_409() {
    let mut env = OwnerTwoDeviceHarness::new();
    // Device A seeds v1, re-seeds v2, edits Home row's `label`, and syncs to server.
    let _ = env.seed_a("maya@v1.example", true);
    let _ = env.seed_a("maya@v2.example", true);
    let a_rows = list_document_rows(&load_doc(&env.host_a, &env.self_local));
    let home_row_id = a_rows
        .iter()
        .find(|r| r.fields.get("label").map(String::as_str) == Some("Home"))
        .unwrap()
        .id
        .clone();
    let mobile_row_id = a_rows
        .iter()
        .find(|r| r.fields.get("label").map(String::as_str) == Some("Mobile"))
        .unwrap()
        .id
        .clone();
    edit_open_doc(
        &env.host_a,
        &mut env.state_a,
        &env.self_local,
        RUNTIME_SEED,
        &json!({
            "kind": "upsertRow", "rowId": home_row_id,
            "fields": { "label": "Primary Home" }, "replaceAllFields": false,
        }),
    );
    pump_until_idle(&env.host_a, &mut env.state_a, &mut env.server);

    // Device B seeds v1 (`seed-init:`), clears `company`, deletes Mobile row, edits Home row's
    // `value` (different field from A!), removes photo-1.jpg, re-seeds v2 (`seed-owner:`),
    // then adds `nickname` after `seed-owner:`.
    let _ = env.seed_b("maya@v1.example", true);
    let extra_slot = list_document_attachments(&load_doc(&env.host_b, &env.self_local))
        .into_iter()
        .find(|a| a.slot_id != "contact-photos:portrait")
        .unwrap()
        .slot_id;
    edit_open_doc(
        &env.host_b,
        &mut env.state_b,
        &env.self_local,
        RUNTIME_SEED_B,
        &json!({
            "kind": "batch",
            "edits": [
                { "kind": "patchFields", "patch": { "company": null } },
                { "kind": "deleteRow", "rowId": mobile_row_id },
                { "kind": "upsertRow", "rowId": home_row_id, "fields": { "value": "555-9999" }, "replaceAllFields": false },
                { "kind": "removeAttachments", "slotIds": [extra_slot] },
            ],
        }),
    );
    let _ = env.seed_b("maya@v2.example", true);
    edit_open_doc(
        &env.host_b,
        &mut env.state_b,
        &env.self_local,
        RUNTIME_SEED_B,
        &json!({ "kind": "patchFields", "patch": { "nickname": "May" } }),
    );
    env.sync_b_and_pull_a();

    for (label, host) in [("dev_a", &env.host_a), ("dev_b", &env.host_b)] {
        let doc = load_doc(host, &env.self_local);
        let fields = read_raw_structured_fields(&doc);
        assert_eq!(
            fields.get("company"),
            None,
            "{label} restored cleared field"
        );
        assert_eq!(
            fields.get("nickname"),
            Some(&RawFieldValue::String("May".to_owned())),
            "{label} lost post-remerge nickname"
        );
        let rows = list_document_rows(&doc);
        assert!(
            !rows.iter().any(|r| r.id == mobile_row_id),
            "{label} restored deleted Mobile row"
        );
        let home = rows.iter().find(|r| r.id == home_row_id).unwrap();
        assert_eq!(
            home.fields.get("label").map(String::as_str),
            Some("Primary Home"),
            "{label} clobbered Device A's row label edit: {home:?}"
        );
        assert_eq!(
            home.fields.get("value").map(String::as_str),
            Some("555-9999"),
            "{label} lost Device B's row value edit: {home:?}"
        );
        let atts = list_document_attachments(&doc);
        assert!(
            !atts.iter().any(|a| a.slot_id == extra_slot),
            "{label} restored removed photo-1.jpg: {atts:?}"
        );
        assert!(atts.iter().any(|a| a.slot_id == "contact-photos:portrait"));
    }
}
