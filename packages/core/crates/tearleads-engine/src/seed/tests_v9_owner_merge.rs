//! Regression tests for owner self-contact row edits/deletions/reordering and
//! synced cross-device photo-removal preservation across `seed_tag` changes.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{
    DocumentRowAttribution, list_document_attachments, list_document_rows,
};
use crate::editing::DocumentSessionEdit;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::deterministic::{seed_folder_id, seed_local_id};
use super::runner::SeedContinuityLocalInput;
use super::spec::MemoryAssetSource;
use super::tests_v9_helpers::{
    V9LocalHarness, apply_v9_session_edit, build_v10_memory_source, delete_attachment_projection,
    v9_local_input, v9_verify_input,
};
use super::verify::VerifySeedLocalInput;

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
    build_v10_memory_source(
        seed_json,
        &[
            ("maya.png", vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4]),
            ("photo-1.jpg", vec![0xFF, 0xD8, 0xFF, 0xE0, 5, 6, 7, 8]),
            ("photo-2.jpg", vec![0xFF, 0xD8, 0xFF, 0xE0, 9, 10, 11, 12]),
        ],
    )
}

pub(super) fn owner_input<'a>(
    key: &'a [u8; 32],
    self_local: &'a str,
) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        ..v9_local_input(key, "device-seed-owner-rows")
    }
}

pub(super) fn owner_verify<'a>(key: &'a [u8; 32], self_local: &'a str) -> VerifySeedLocalInput<'a> {
    VerifySeedLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        ..v9_verify_input(key)
    }
}

#[test]
fn local_seed_owner_merge_preserves_edited_deleted_and_reordered_rows_on_tag_change() {
    let (mut h, key) = V9LocalHarness::new("seed-v9-owner-rows", "owner-rows.db", 94, 54);
    let self_local = "self_contact_v1_rowsfp";

    let row_a = json!({ "recordType": "postalAddress", "label": "Home", "street": "10 Alder Way", "locality": "Port Alder", "region": "CS", "postalCode": "98001", "countryCode": "US" });
    let row_b = json!({ "recordType": "postalAddress", "label": "Work", "street": "20 Harbor Blvd", "locality": "Port Alder", "region": "CS", "postalCode": "98002", "countryCode": "US" });
    let row_n = json!({ "recordType": "postalAddress", "label": "Studio", "street": "30 Pier St", "locality": "Port Alder", "region": "CS", "postalCode": "98003", "countryCode": "US" });
    let mut src_v1 =
        build_owner_rows_source(&json!([row_a, row_b]), &json!([]), "maya@reyes.example");
    let input = owner_input(&key, self_local);
    let _ = h.seed(&mut src_v1, &input);

    // User edits row A ("Home" -> "10 Alder Way Apt 2") and deletes row B ("Work").
    let recon0 = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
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
    apply_v9_session_edit(
        &mut h.db,
        self_local,
        &h.contacts_id,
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
    let _ = h.seed(&mut src_v2, &input);
    let recon1 = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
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
    let _ = h.verify(&mut src_v2, &owner_verify(&key, self_local));
}

#[test]
fn local_seed_owner_merge_second_device_changed_tag_respects_synced_photo_removal() {
    let (mut h, key) = V9LocalHarness::new("seed-v9-owner-2nd-dev", "owner-2nd.db", 95, 55);
    let self_local = "self_contact_v1_2nddevfp";

    let mut src_v1 = build_owner_rows_source(
        &json!([]),
        &json!([{ "file": "photo-1.jpg", "mimeType": "image/jpeg" }]),
        "maya@reyes.example",
    );
    let input = owner_input(&key, self_local);
    let _ = h.seed(&mut src_v1, &input);

    // Remove photo-1.jpg on device 1 via real editing session.
    let removed_slot = list_attachment_blob_projections(&mut h.db, self_local)
        .unwrap()
        .into_iter()
        .find(|p| p.slot_id != "contact-photos:portrait")
        .unwrap()
        .slot_id;
    apply_v9_session_edit(
        &mut h.db,
        self_local,
        &h.contacts_id,
        95,
        &DocumentSessionEdit::RemoveAttachments {
            slot_ids: vec![removed_slot.clone()],
        },
    );

    // Simulate a second / ephemeral device: NO local detached_at row exists.
    delete_attachment_projection(&mut h.db, self_local, &removed_slot);

    // Reseed with a CHANGED seed_tag (new email + brand-new photo-2.jpg alongside photo-1.jpg).
    let mut src_v2 = build_owner_rows_source(
        &json!([]),
        &json!([
            { "file": "photo-1.jpg", "mimeType": "image/jpeg" },
            { "file": "photo-2.jpg", "mimeType": "image/jpeg" }
        ]),
        "maya.v2@reyes.example",
    );
    let r2 = h.seed(&mut src_v2, &input);
    assert_eq!(
        r2.attachments_written, 1,
        "only brand-new photo-2.jpg must be written"
    );
    let recon = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
    let live = list_document_attachments(&recon.doc);
    assert_eq!(
        live.len(),
        2,
        "portrait + new photo-2.jpg, not removed photo-1.jpg"
    );
    assert!(!live.iter().any(|a| a.slot_id == removed_slot));
    assert_eq!(
        h.verify(&mut src_v2, &owner_verify(&key, self_local))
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
    build_v10_memory_source(seed_json, &[])
}

#[test]
fn calendar_member_additions_differing_only_by_date_all_apply_survive_edits_and_verify() {
    let (mut h, key) = V9LocalHarness::new("seed-v9-cal-date-only", "cal-date-only.db", 96, 56);
    let mut src = calendar_date_only_source();

    let mut input = SeedContinuityLocalInput {
        apply_member_additions: true,
        ..v9_local_input(&key, "device-seed-cal-date")
    };
    let r1 = h.seed(&mut src, &input);
    let cal_local =
        seed_local_id(&key, "root-1", &r1.dataset_sha256, "folder/0/calendar/0").unwrap();
    let recon1 = reconstruct_document_from_storage(&mut h.db, "documents", &cal_local, 1).unwrap();
    let rows1 = list_document_rows(&recon1.doc);
    assert_eq!(
        rows1.len(),
        3,
        "owner + both date-differing member Standup rows must apply"
    );

    // Multi-day reseed must be idempotent and verify_seed_local must pass.
    input.reference_date = Some("2026-04-05");
    let _ = h.seed(&mut src, &input);
    let recon2 = reconstruct_document_from_storage(&mut h.db, "documents", &cal_local, 1).unwrap();
    assert_eq!(list_document_rows(&recon2.doc).len(), 3);
    let _ = h.verify(
        &mut src,
        &VerifySeedLocalInput {
            verify_folders_reference_date: Some("2026-04-05"),
            expect_member_additions: true,
            ..v9_verify_input(&key)
        },
    );

    // User edits member addition 0's title; reseeding must NOT revert the edit.
    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    let edited_id = rows1[1].id.clone();
    let mut edited_fields = rows1[1].fields.clone();
    edited_fields.insert("title".to_owned(), "Team Standup".to_owned());
    apply_v9_session_edit(
        &mut h.db,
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
    let _ = h.seed(&mut src, &input);
    let recon3 = reconstruct_document_from_storage(&mut h.db, "documents", &cal_local, 1).unwrap();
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
