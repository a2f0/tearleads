//! Schema v9 Continuity tests: `organizationName`, `owner` self-contact,
//! `contact.photos`, `note.attachments`, `folder.icon`, `folder.linkedDocuments`,
//! `folder.primaryDocument`, `todo_list` subtasks/assignees/`dueOffsetDays`,
//! `calendar` `exdates`/`repeatUntil`/`additions`, `trash`, `externalShares`,
//! and multi-day idempotency.

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, list_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    HistoryUpdateState, get_history_checkpoint, list_queued_history_updates,
};

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::list_document_rows;
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db, seed_container};

use super::container_metadata::CONTAINER_METADATA_APP_KIND;
use super::deterministic::{
    derive_stable_document_id, seed_digest_bytes, seed_digest_str, seed_folder_id, seed_local_id,
};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, seed_continuity_local};
use super::spec::{MemoryAssetSource, load_continuity_assets, parse_seed_spec_json};
use super::verify::{VerifySeedLocalInput, verify_seed_local};

fn v9_showcase_folders_json() -> Value {
    json!([{
        "name": "Family",
        "icon": "theme:users",
        "favorite": true,
        "grants": [{ "group": "Family", "access": "write" }],
        "notes": [],
        "files": [{
            "id": "porch-railing",
            "favorite": true,
            "kind": "todo_list",
            "fields": { "listName": "Porch railing" },
            "attachments": [],
            "rows": [
                {
                    "id": "install-weekend",
                    "text": "Book install weekend",
                    "priority": "high",
                    "dueOffsetDays": "6",
                    "assigneeContact": "maya-reyes",
                    "order": "1"
                },
                {
                    "parentRef": "install-weekend",
                    "text": "Order cedar rails",
                    "priority": "medium",
                    "dueOffsetDays": "2",
                    "assigneeContact": "maya-reyes",
                    "order": "2"
                }
            ],
            "additions": [{
                "author": "rosa-reyes",
                "rows": [{
                    "parentRef": "install-weekend",
                    "text": "Pick stain color",
                    "priority": "low",
                    "dueOffsetDays": "4",
                    "assigneeContact": "rosa-reyes",
                    "order": "3"
                }]
            }]
        }],
        "calendars": [{
            "name": "Family",
            "color": "teal",
            "timeZone": "America/Los_Angeles",
            "events": [{
                "title": "Sunday dinner",
                "start": { "kind": "firstWeekdayOfMonth", "weekday": 0, "monthOffset": -1 },
                "startTime": "17:30",
                "endTime": "20:00",
                "repeat": "weekly",
                "exdates": [{ "kind": "firstWeekdayOfMonth", "weekday": 0, "monthOffset": 0 }],
                "repeatUntil": { "kind": "monthDay", "day": 28, "monthOffset": 2 }
            }],
            "additions": [{
                "author": "rosa-reyes",
                "events": [{
                    "title": "Clinic follow-up",
                    "start": { "kind": "offsetDays", "days": 5 },
                    "startTime": "10:00",
                    "endTime": "11:00"
                }]
            }]
        }],
        "folders": [{
            "name": "Mom",
            "icon": "theme:user",
            "notes": [{ "id": "mom-notes", "text": "Mom care notes" }],
            "linkedDocuments": ["rosa-reyes", "health-policy"],
            "primaryDocument": "rosa-reyes"
        }]
    }])
}

pub(super) fn build_v9_showcase_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "organizationName": "Reyes-Okafor Household",
        "owner": {
            "id": "maya-reyes",
            "avatar": { "file": "maya.png", "mimeType": "image/png" },
            "photos": [{ "file": "dinner.jpg", "mimeType": "image/jpeg" }],
            "fields": { "firstName": "Maya", "lastName": "Reyes", "birthday": "1991-03-14" }
        },
        "contacts": [{
            "id": "rosa-reyes",
            "avatar": { "file": "rosa.png", "mimeType": "image/png" },
            "photos": [{ "file": "dinner.jpg", "mimeType": "image/jpeg" }],
            "fields": { "firstName": "Rosa", "lastName": "Reyes", "nickname": "Mom" }
        }],
        "notes": [{
            "id": "design-review",
            "favorite": true,
            "text": "Design review\nAttached brand mark.",
            "attachments": [{ "file": "mark.svg", "mimeType": "image/svg+xml" }]
        }],
        "files": [{
            "id": "health-policy",
            "kind": "insurance_policy",
            "fields": { "policyType": "health", "insurer": "Cascadia Health" },
            "attachments": []
        }],
        "groups": [{ "name": "Family", "members": ["rosa-reyes"] }],
        "folders": v9_showcase_folders_json(),
        "trash": {
            "notes": [{ "id": "old-draft", "text": "Old 2025 draft" }],
            "files": [{ "id": "old-wifi", "kind": "passcode", "fields": { "title": "Old Wi-Fi" }, "attachments": [] }]
        },
        "externalShares": [{
            "owner": "rosa-reyes",
            "organizationName": "88 Juniper Lane",
            "folders": [{
                "name": "Family Estate",
                "icon": "theme:shield-check",
                "access": "read",
                "notes": [{ "id": "house-binder", "text": "House records" }]
            }]
        }]
    })
    .to_string();

    let maya = b"PNG-MAYA-AVATAR".to_vec();
    let rosa = b"PNG-ROSA-AVATAR".to_vec();
    let dinner = b"JPG-FAMILY-DINNER".to_vec();
    let mark = b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".to_vec();
    let expectations = r#"{"schemaVersion":10}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_str(&seed_json) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": seed_digest_str(&expectations) },
            { "path": "tearleads/maya.png", "bytes": maya.len(), "sha256": seed_digest_bytes(&maya) },
            { "path": "tearleads/rosa.png", "bytes": rosa.len(), "sha256": seed_digest_bytes(&rosa) },
            { "path": "tearleads/dinner.jpg", "bytes": dinner.len(), "sha256": seed_digest_bytes(&dinner) },
            { "path": "tearleads/mark.svg", "bytes": mark.len(), "sha256": seed_digest_bytes(&mark) }
        ]
    })
    .to_string();

    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    src.insert("tearleads/maya.png", maya);
    src.insert("tearleads/rosa.png", rosa);
    src.insert("tearleads/dinner.jpg", dinner);
    src.insert("tearleads/mark.svg", mark);
    src
}

fn assert_v9_org_and_folders(
    db: &mut impl StoragePort,
    key: &[u8; 32],
    dataset_sha256: &str,
    contacts_container_id: &str,
    self_local_id: &str,
) {
    // Organization Metadata is server-provisioned: local seeding must NOT create
    // a colliding device-first container or org-profile document when absent.
    assert!(
        get_document(db, "documents", "org-profile:org-1")
            .unwrap()
            .is_none()
    );
    assert!(
        list_all_containers(db)
            .unwrap()
            .iter()
            .all(|c| c.system_slot.as_deref() != Some("org-metadata:org-1"))
    );
    assert!(
        get_document(db, "documents", self_local_id)
            .unwrap()
            .is_some()
    );

    let family_id = seed_folder_id(key, "root-1", "Family").unwrap();
    let mom_id = seed_folder_id(key, &family_id, "Mom").unwrap();
    assert_eq!(
        get_container(db, &family_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:users")
    );
    assert_eq!(
        get_container(db, &mom_id).unwrap().unwrap().icon.as_deref(),
        Some("theme:user")
    );
    let rosa_local = seed_local_id(key, "root-1", dataset_sha256, "contact/0").unwrap();
    let rosa_doc_id = derive_stable_document_id(&rosa_local);
    let rosa_links = list_document_container_links(db, &rosa_local).unwrap();
    assert!(rosa_links.iter().any(|id| id == contacts_container_id));
    assert!(rosa_links.contains(&mom_id));

    let mom_meta =
        reconstruct_document_from_storage(db, CONTAINER_METADATA_APP_KIND, &mom_id, 1).unwrap();
    assert!(matches!(
        mom_meta.doc.get_map("container").get("primaryDocumentId"),
        Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s))) if *s == rosa_doc_id
    ));
    let mom_queued = list_queued_history_updates(db, CONTAINER_METADATA_APP_KIND, &mom_id).unwrap();
    assert!(
        mom_queued
            .iter()
            .any(|row| matches!(row.state, HistoryUpdateState::Outbox { .. })),
        "expected Outbox history update queued for primaryDocumentId"
    );
    assert_ne!(
        mom_meta.doc.oplog_vv().keys().copied().collect::<Vec<_>>(),
        vec![1_u64],
        "primaryDocumentId must not be written under hard-coded Loro peer 1"
    );
}

fn assert_v9_todo_and_calendar(db: &mut impl StoragePort, key: &[u8; 32], dataset_sha256: &str) {
    let todo_local = seed_local_id(key, "root-1", dataset_sha256, "folder/0/file/0").unwrap();
    let todo_recon = reconstruct_document_from_storage(db, "documents", &todo_local, 1).unwrap();
    let todo_rows = list_document_rows(&todo_recon.doc);
    assert_eq!(todo_rows.len(), 3);
    assert_eq!(
        todo_rows[0].fields.get("dueDate").map(String::as_str),
        Some("2026-04-07")
    );
    assert_eq!(
        todo_rows[0].fields.get("assignee").map(String::as_str),
        Some("user-maya")
    );
    assert_eq!(
        todo_rows[1].fields.get("parentId").map(String::as_str),
        Some(todo_rows[0].id.as_str())
    );
    assert_eq!(
        todo_rows[2].fields.get("parentId").map(String::as_str),
        Some(todo_rows[0].id.as_str())
    );

    let cal_local = seed_local_id(key, "root-1", dataset_sha256, "folder/0/calendar/0").unwrap();
    let cal_recon = reconstruct_document_from_storage(db, "documents", &cal_local, 1).unwrap();
    let cal_rows = list_document_rows(&cal_recon.doc);
    assert_eq!(cal_rows.len(), 2);
    assert_eq!(
        cal_rows[0].fields.get("exdates").map(String::as_str),
        Some("2026-04-05")
    );
    assert_eq!(
        cal_rows[0].fields.get("repeatUntil").map(String::as_str),
        Some("2026-06-28")
    );
    assert_eq!(
        cal_rows[1].fields.get("title").map(String::as_str),
        Some("Clinic follow-up")
    );
}

#[test]
fn schema_v9_local_seed_and_verify_covers_all_features_and_is_multiday_idempotent() {
    let dir = TempTestDir::new("seed-v9-showcase");
    let mut db = open_chacha_db(&dir, "v9.db", 71);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let mut source = build_v9_showcase_source();
    let key = [21_u8; 32];
    let enc_key = [22_u8; 32];
    let self_local_id = "self_contact_v1_deadbeef";
    let enc_pub_b64 = "QUFB";
    seed_container(&mut db, "root-1", "org-1", None, true);

    let input_day1 = SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: Some(&enc_key),
        reference_date: Some("2026-04-01"),
        apply_member_additions: true,
        owner_self_contact_local_id: Some(self_local_id),
        owner_encapsulation_public_key_b64: Some(enc_pub_b64),
        runtime_peer_seed: Some("device-seed-a"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let r1 = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input_day1).unwrap();
    assert_eq!(r1.documents_created, 9);
    assert_eq!(r1.folders_created, 2);
    assert_eq!(r1.file_additions_applied, 2);

    let loaded = load_continuity_assets(&mut source).unwrap();
    assert_v9_org_and_folders(
        &mut db,
        &key,
        &loaded.dataset_sha256,
        &r1.contacts_container_id,
        self_local_id,
    );
    assert_v9_todo_and_calendar(&mut db, &key, &loaded.dataset_sha256);

    let input_day2 = SeedContinuityLocalInput {
        reference_date: Some("2026-04-02"),
        ..input_day1
    };
    let r2 = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input_day2).unwrap();
    assert_eq!(r2.documents_created, 0);
    assert_eq!(r2.documents_skipped_existing, 9);
    assert_eq!(r2.file_additions_applied, 0);

    let verify_report = verify_seed_local(
        &mut db,
        &mut blobs,
        &mut source,
        &VerifySeedLocalInput {
            root_id: "root-1",
            writer_user_id: "user-maya",
            signing_private_key: &key,
            epoch1_user_encryption_secret_key: Some(&enc_key),
            verify_folders_reference_date: Some("2026-04-02"),
            expect_member_additions: true,
            owner_self_contact_local_id: Some(self_local_id),
            owner_encapsulation_public_key_b64: Some(enc_pub_b64),
        },
    )
    .unwrap();
    assert_eq!(verify_report.documents_verified, 9);
    assert_eq!(verify_report.folders_verified, 2);
}

#[test]
fn schema_v9_validation_rejects_invalid_v9_fields() {
    let invalid_cases: &[(&str, &str)] = &[
        (
            "empty organizationName",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","organizationName":"  "}"#,
        ),
        (
            "invalid folder icon",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","folders":[{"name":"F","icon":"bad-icon"}]}"#,
        ),
        (
            "primaryDocument not in linkedDocuments",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"a","fields":{"firstName":"A","lastName":"B"}}],"folders":[{"name":"F","linkedDocuments":[],"primaryDocument":"a"}]}"#,
        ),
        (
            "unknown linkedDocuments id",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","folders":[{"name":"F","linkedDocuments":["missing"]}]}"#,
        ),
        (
            "non-writer calendar addition",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"a","fields":{"firstName":"A","lastName":"B"}}],"groups":[{"name":"V","members":["a"]}],"folders":[{"name":"F","grants":[{"group":"V","access":"read"}],"calendars":[{"name":"C","color":"blue","timeZone":"UTC","events":[{"title":"E","start":{"kind":"offsetDays","days":0}}],"additions":[{"author":"a","events":[{"title":"E2","start":{"kind":"offsetDays","days":1}}]}]}]}]}"#,
        ),
        (
            "externalShare owner not in groups",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"a","fields":{"firstName":"A","lastName":"B"}}],"externalShares":[{"owner":"a","organizationName":"Org","folders":[{"name":"Shared","access":"read"}]}]}"#,
        ),
        (
            "duplicate symbolic document id",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","notes":[{"id":"dup","text":"A"},{"id":"dup","text":"B"}]}"#,
        ),
        (
            "invalid todo dueOffsetDays",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","files":[{"kind":"todo_list","fields":{"title":"T"},"attachments":[],"rows":[{"title":"X","dueOffsetDays":"soon"}]}]}"#,
        ),
        (
            "unknown todo parentRef",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","files":[{"kind":"todo_list","fields":{"title":"T"},"attachments":[],"rows":[{"title":"X","parentRef":"missing"}]}]}"#,
        ),
        (
            "unknown todo assigneeContact",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","files":[{"kind":"todo_list","fields":{"title":"T"},"attachments":[],"rows":[{"title":"X","assigneeContact":"stranger"}]}]}"#,
        ),
    ];
    for (label, raw) in invalid_cases {
        assert!(
            parse_seed_spec_json(raw).is_err(),
            "expected v9 validation failure for '{label}'"
        );
    }
}

#[test]
fn local_seeding_skips_member_additions_on_remotely_purged_folder_docs() {
    let dir = TempTestDir::new("seed-local-purged-adds");
    let mut db = open_chacha_db(&dir, "purged-adds.db", 13);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let mut source = super::tests_spec::build_sample_continuity_source();
    let key = [12_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);

    let base_input = SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-owner",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: Some(&[13_u8; 32]),
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
        runtime_peer_seed: None,
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &base_input).unwrap();

    let loaded = load_continuity_assets(&mut source).unwrap();
    let folder_note_id =
        seed_local_id(&key, "root-1", &loaded.dataset_sha256, "folder/0/note/0").unwrap();
    let before_cp = get_history_checkpoint(&mut db, "documents", &folder_note_id)
        .unwrap()
        .unwrap();
    let mut purged_row = get_document(&mut db, "documents", &folder_note_id)
        .unwrap()
        .unwrap();
    purged_row.sync_failure = DocumentSyncFailure::RemotelyPurged {
        message: "purged".to_owned(),
        attempted_at: "2026-04-01T00:00:00.000Z".to_owned(),
    };
    upsert_document(&mut db, &purged_row).unwrap();

    let with_adds = seed_continuity_local(
        &mut db,
        &mut blobs,
        &clock,
        &mut source,
        &SeedContinuityLocalInput {
            apply_member_additions: true,
            ..base_input
        },
    )
    .unwrap();
    assert_eq!(with_adds.documents_skipped_purged, 1);
    assert_eq!(with_adds.note_additions_applied, 0);
    let after_cp = get_history_checkpoint(&mut db, "documents", &folder_note_id)
        .unwrap()
        .unwrap();
    assert_eq!(after_cp.snapshot, before_cp.snapshot);
    assert_eq!(after_cp.revision, before_cp.revision);
}
