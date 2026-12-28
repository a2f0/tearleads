//! Regression tests for owner self-contact row edits/deletions/reordering and
//! synced cross-device photo-removal preservation across `seed_tag` changes.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_core::canonical::StringMap;

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::{
    DocumentRowAttribution, list_document_attachments, list_document_rows,
};
use crate::editing::{
    DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    OpenDocumentSessionOptions,
};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::deterministic::{seed_digest_bytes, seed_digest_str, seed_system_container_id};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, seed_continuity_local};
use super::spec::MemoryAssetSource;
use super::verify::{VerifySeedLocalInput, verify_seed_local};

pub(super) fn build_owner_rows_source(
    rows: &serde_json::Value,
    photos: &serde_json::Value,
    email: &str,
) -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "owner": {
            "id": "maya-reyes",
            "avatar": { "file": "maya.png", "mimeType": "image/png" },
            "photos": photos,
            "fields": { "firstName": "Maya", "lastName": "Reyes", "email": email },
            "rows": rows
        }
    })
    .to_string();
    let maya = vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4];
    let p1 = vec![0xFF, 0xD8, 0xFF, 0xE0, 5, 6, 7, 8];
    let p2 = vec![0xFF, 0xD8, 0xFF, 0xE0, 9, 10, 11, 12];
    let expectations = r#"{"schemaVersion":10}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_str(&seed_json) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": seed_digest_str(&expectations) },
            { "path": "tearleads/maya.png", "bytes": maya.len(), "sha256": seed_digest_bytes(&maya) },
            { "path": "tearleads/photo-1.jpg", "bytes": p1.len(), "sha256": seed_digest_bytes(&p1) },
            { "path": "tearleads/photo-2.jpg", "bytes": p2.len(), "sha256": seed_digest_bytes(&p2) }
        ]
    })
    .to_string();
    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    src.insert("tearleads/maya.png", maya);
    src.insert("tearleads/photo-1.jpg", p1);
    src.insert("tearleads/photo-2.jpg", p2);
    src
}

pub(super) fn owner_input<'a>(
    key: &'a [u8; 32],
    self_local: &'a str,
) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: key,
        epoch1_user_encryption_secret_key: None,
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        runtime_peer_seed: Some("device-seed-owner-rows"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    }
}

pub(super) fn owner_verify<'a>(key: &'a [u8; 32], self_local: &'a str) -> VerifySeedLocalInput<'a> {
    VerifySeedLocalInput {
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: key,
        epoch1_user_encryption_secret_key: None,
        verify_folders_reference_date: Some("2026-04-01"),
        expect_member_additions: false,
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
    }
}

pub(super) fn apply_owner_session_edit(
    db: &mut impl StoragePort,
    self_local: &str,
    contacts_id: &str,
    peer_id: u8,
    edit: &DocumentSessionEdit,
) {
    let mut mgr = DocumentSessionManager::new();
    let mut rng = TestRng(peer_id);
    let mut opts = OpenDocumentSessionOptions::new(
        self_local.to_owned(),
        u64::from(peer_id),
        "2026-04-02T00:00:00.000Z",
    );
    opts.container_id = Some(contacts_id.to_owned());
    opts.organization_id = Some("org-1".to_owned());
    let _ = mgr.open_session(db, &mut rng, &opts).unwrap();
    let _ = mgr
        .apply_edit(
            db,
            &mut rng,
            self_local,
            edit,
            DocumentSessionCommitMode::Immediate,
            "2026-04-02T00:00:01.000Z",
        )
        .unwrap();
}

#[test]
fn local_seed_owner_merge_preserves_edited_deleted_and_reordered_rows_on_tag_change() {
    let dir = TempTestDir::new("seed-v9-owner-rows");
    let mut db = open_chacha_db(&dir, "owner-rows.db", 94);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [54_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);
    let self_local = "self_contact_v1_rowsfp";

    let row_a = json!({ "recordType": "postalAddress", "label": "Home", "street": "10 Alder Way", "locality": "Port Alder", "region": "CS", "postalCode": "98001", "countryCode": "US" });
    let row_b = json!({ "recordType": "postalAddress", "label": "Work", "street": "20 Harbor Blvd", "locality": "Port Alder", "region": "CS", "postalCode": "98002", "countryCode": "US" });
    let row_n = json!({ "recordType": "postalAddress", "label": "Studio", "street": "30 Pier St", "locality": "Port Alder", "region": "CS", "postalCode": "98003", "countryCode": "US" });
    let mut src_v1 =
        build_owner_rows_source(&json!([row_a, row_b]), &json!([]), "maya@reyes.example");
    let input = owner_input(&key, self_local);
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut src_v1, &input).unwrap();

    // User edits row A ("Home" -> "10 Alder Way Apt 2") and deletes row B ("Work").
    let recon0 = reconstruct_document_from_storage(&mut db, "documents", self_local, 1).unwrap();
    let initial_rows = list_document_rows(&recon0.doc);
    let id_a = initial_rows
        .iter()
        .find(|r| r.fields.get("label").map(String::as_str) == Some("Home"))
        .unwrap()
        .id
        .clone();
    let id_b = initial_rows
        .iter()
        .find(|r| r.fields.get("label").map(String::as_str) == Some("Work"))
        .unwrap()
        .id
        .clone();
    let edited_a = StringMap::from_pairs([
        ("recordType".to_owned(), "postalAddress".to_owned()),
        ("label".to_owned(), "Home".to_owned()),
        ("street".to_owned(), "10 Alder Way Apt 2".to_owned()),
        ("locality".to_owned(), "Port Alder".to_owned()),
        ("region".to_owned(), "CS".to_owned()),
        ("postalCode".to_owned(), "98001".to_owned()),
        ("countryCode".to_owned(), "US".to_owned()),
    ]);
    apply_owner_session_edit(
        &mut db,
        self_local,
        &contacts_id,
        94,
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::UpsertRow {
                row_id: id_a.clone(),
                fields: edited_a,
                replace_all_fields: true,
                attribution: DocumentRowAttribution {
                    user_id: "user-maya".to_owned(),
                    at: "2026-04-02T00:00:01.000Z".to_owned(),
                },
            },
            DocumentSessionEdit::DeleteRow { row_id: id_b },
        ]),
    );

    // Reseed with changed seed_tag AND new row N prepended before [A, B].
    let mut src_v2 = build_owner_rows_source(
        &json!([row_n, row_a, row_b]),
        &json!([]),
        "maya.v2@reyes.example",
    );
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut src_v2, &input).unwrap();
    let recon1 = reconstruct_document_from_storage(&mut db, "documents", self_local, 1).unwrap();
    let after = list_document_rows(&recon1.doc);
    assert_eq!(after.len(), 2);
    assert!(after.iter().any(|r| {
        r.id == id_a && r.fields.get("street").map(String::as_str) == Some("10 Alder Way Apt 2")
    }));
    assert!(
        after
            .iter()
            .any(|r| r.fields.get("label").map(String::as_str) == Some("Studio"))
    );
    assert!(
        !after
            .iter()
            .any(|r| r.fields.get("label").map(String::as_str) == Some("Work"))
    );
    let _ = verify_seed_local(
        &mut db,
        &mut blobs,
        &mut src_v2,
        &owner_verify(&key, self_local),
    )
    .unwrap();
}

#[test]
fn local_seed_owner_merge_second_device_changed_tag_respects_synced_photo_removal() {
    let dir = TempTestDir::new("seed-v9-owner-2nd-dev");
    let mut db = open_chacha_db(&dir, "owner-2nd.db", 95);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [55_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);
    let self_local = "self_contact_v1_2nddevfp";

    let mut src_v1 = build_owner_rows_source(
        &json!([]),
        &json!([{ "file": "photo-1.jpg", "mimeType": "image/jpeg" }]),
        "maya@reyes.example",
    );
    let input = owner_input(&key, self_local);
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut src_v1, &input).unwrap();

    // Remove photo-1.jpg on device 1 via real editing session.
    let removed_slot = list_attachment_blob_projections(&mut db, self_local)
        .unwrap()
        .into_iter()
        .find(|p| p.slot_id != "contact-photos:portrait")
        .unwrap()
        .slot_id;
    apply_owner_session_edit(
        &mut db,
        self_local,
        &contacts_id,
        95,
        &DocumentSessionEdit::RemoveAttachments {
            slot_ids: vec![removed_slot.clone()],
        },
    );

    // Simulate a second / ephemeral device: NO local detached_at row exists.
    let _ = db
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_attachment_blob_projection" WHERE local_id = ?1 AND slot_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(self_local.to_owned()),
                SqlValue::Text(removed_slot.clone()),
            ],
        })
        .unwrap();

    // Reseed with a CHANGED seed_tag (new email + brand-new photo-2.jpg alongside photo-1.jpg).
    let mut src_v2 = build_owner_rows_source(
        &json!([]),
        &json!([
            { "file": "photo-1.jpg", "mimeType": "image/jpeg" },
            { "file": "photo-2.jpg", "mimeType": "image/jpeg" }
        ]),
        "maya.v2@reyes.example",
    );
    let r2 = seed_continuity_local(&mut db, &mut blobs, &clock, &mut src_v2, &input).unwrap();
    assert_eq!(
        r2.attachments_written, 1,
        "only brand-new photo-2.jpg must be written"
    );
    let recon = reconstruct_document_from_storage(&mut db, "documents", self_local, 1).unwrap();
    let live = list_document_attachments(&recon.doc);
    assert_eq!(
        live.len(),
        2,
        "portrait + new photo-2.jpg, not removed photo-1.jpg"
    );
    assert!(!live.iter().any(|a| a.slot_id == removed_slot));
    assert_eq!(
        verify_seed_local(
            &mut db,
            &mut blobs,
            &mut src_v2,
            &owner_verify(&key, self_local)
        )
        .unwrap()
        .attachments_verified,
        2
    );
}

fn calendar_date_only_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [{ "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Reyes" } }],
        "groups": [{ "name": "Family", "members": ["rosa"] }],
        "folders": [{
            "name": "Family",
            "grants": [{ "group": "Family", "access": "write" }],
            "calendars": [{
                "name": "Team",
                "color": "blue",
                "timeZone": "America/Los_Angeles",
                "events": [{ "title": "Standup", "start": { "kind": "offsetDays", "days": 1 }, "startTime": "09:00", "endTime": "09:30" }],
                "additions": [
                    { "author": "rosa", "events": [{ "title": "Standup", "start": { "kind": "offsetDays", "days": 2 }, "startTime": "09:00", "endTime": "09:30" }] },
                    { "author": "rosa", "events": [{ "title": "Standup", "start": { "kind": "offsetDays", "days": 3 }, "startTime": "09:00", "endTime": "09:30" }] }
                ]
            }]
        }]
    })
    .to_string();
    let expectations = r#"{"schemaVersion":10}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_str(&seed_json) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": seed_digest_str(&expectations) }
        ]
    })
    .to_string();
    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    src
}

#[test]
fn calendar_member_additions_differing_only_by_date_all_apply_survive_edits_and_verify() {
    use super::deterministic::{seed_folder_id, seed_local_id};

    let dir = TempTestDir::new("seed-v9-cal-date-only");
    let mut db = open_chacha_db(&dir, "cal-date-only.db", 96);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [56_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);
    let mut src = calendar_date_only_source();

    let mut input = SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: None,
        reference_date: Some("2026-04-01"),
        apply_member_additions: true,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
        runtime_peer_seed: Some("device-seed-cal-date"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let r1 = seed_continuity_local(&mut db, &mut blobs, &clock, &mut src, &input).unwrap();
    let cal_local =
        seed_local_id(&key, "root-1", &r1.dataset_sha256, "folder/0/calendar/0").unwrap();
    let recon1 = reconstruct_document_from_storage(&mut db, "documents", &cal_local, 1).unwrap();
    let rows1 = list_document_rows(&recon1.doc);
    assert_eq!(
        rows1.len(),
        3,
        "owner + both date-differing member Standup rows must apply"
    );

    // Multi-day reseed must be idempotent and verify_seed_local must pass.
    input.reference_date = Some("2026-04-05");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut src, &input).unwrap();
    let recon2 = reconstruct_document_from_storage(&mut db, "documents", &cal_local, 1).unwrap();
    assert_eq!(list_document_rows(&recon2.doc).len(), 3);
    let _ = verify_seed_local(
        &mut db,
        &mut blobs,
        &mut src,
        &VerifySeedLocalInput {
            root_id: "root-1",
            writer_user_id: "user-maya",
            signing_private_key: &key,
            epoch1_user_encryption_secret_key: None,
            verify_folders_reference_date: Some("2026-04-05"),
            expect_member_additions: true,
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        },
    )
    .unwrap();

    // User edits member addition 0's title; reseeding must NOT revert the edit.
    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    let edited_id = rows1[1].id.clone();
    let mut edited_fields = rows1[1].fields.clone();
    edited_fields.insert("title".to_owned(), "Team Standup".to_owned());
    apply_owner_session_edit(
        &mut db,
        &cal_local,
        &family_id,
        96,
        &DocumentSessionEdit::UpsertRow {
            row_id: edited_id.clone(),
            fields: edited_fields,
            replace_all_fields: true,
            attribution: DocumentRowAttribution {
                user_id: "user-maya".to_owned(),
                at: "2026-04-02T00:00:01.000Z".to_owned(),
            },
        },
    );
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut src, &input).unwrap();
    let recon3 = reconstruct_document_from_storage(&mut db, "documents", &cal_local, 1).unwrap();
    let rows3 = list_document_rows(&recon3.doc);
    assert_eq!(rows3.len(), 3);
    assert_eq!(
        rows3
            .iter()
            .find(|r| r.id == edited_id)
            .and_then(|r| r.fields.get("title"))
            .map(String::as_str),
        Some("Team Standup"),
        "user edit to member-added calendar row must survive reseed"
    );
}
