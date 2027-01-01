#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::repos::history::get_history_checkpoint;

use crate::blobs::MemoryBlobStore;
use crate::test_support::{TempTestDir, open_chacha_db, seed_container};

use super::deterministic::{seed_digest_bytes, seed_digest_str};
use super::document_builder::{
    LocalSeedDocumentOutcome, LocalSeedDocumentParams, SeedDocumentBuildInput,
    create_seeded_document_local,
};
use super::documents::{
    SeedDocument, append_note_addition, continuity_documents, continuity_folders,
    continuity_groups, pending_file_addition,
};
use super::ordered_json::OrderedFields;
use super::spec::{
    MemoryAssetSource, SeedFileAddition, load_continuity_assets, parse_seed_spec_json,
};

fn sample_seed_json() -> String {
    json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            {
                "id": "rosa",
                "fields": { "firstName": "Rosa", "lastName": "Diaz" },
                "rows": [
                    { "recordType": "email", "label": "Work", "value": "rosa@example.test" }
                ],
                "avatar": { "file": "rosa.jpg", "mimeType": "image/jpeg" }
            },
            {
                "id": "mateo",
                "fields": { "firstName": "Mateo", "lastName": "Silva" }
            }
        ],
        "notes": [
            { "text": "Emergency Contacts\n\nCall Rosa first." }
        ],
        "files": [
            {
                "kind": "vehicle",
                "fields": { "make": "Honda", "model": "CR-V", "year": "2024" },
                "attachments": [
                    { "file": "car.jpg", "mimeType": "image/jpeg", "slot": "vehicle-photos", "avatar": true },
                    { "file": "title.pdf", "mimeType": "application/pdf", "slot": "title" }
                ]
            },
            {
                "kind": "json_file",
                "fields": { "fileName": "config.json" },
                "attachments": [],
                "text": "{\"ok\":true}"
            },
            {
                "kind": "weight",
                "fields": { "displayUnit": "lb" },
                "attachments": [],
                "rows": [
                    { "measuredAt": "2026-04-01T07:30:00Z", "value": "168.4" }
                ]
            }
        ],
        "groups": [
            { "name": "Family", "members": ["rosa", "mateo"] }
        ],
        "folders": [sample_household_folder()]
    })
    .to_string()
}

fn sample_household_folder() -> serde_json::Value {
    json!({
        "name": "Household",
        "grants": [{ "group": "Family", "access": "write" }],
        "notes": [
            {
                "text": "Groceries\n- Milk",
                "additions": [
                    { "author": "rosa", "text": "- Coffee" }
                ]
            }
        ],
        "files": [
            {
                "kind": "todo_list",
                "fields": { "title": "Weekend Chores" },
                "attachments": [],
                "rows": [
                    { "title": "Mow lawn", "status": "open" }
                ],
                "additions": [
                    {
                        "author": "rosa",
                        "fields": { "notes": "Start early" },
                        "rows": [{ "title": "Buy mulch", "status": "open" }]
                    },
                    {
                        "author": "mateo",
                        "fields": { "notes": "Finished by noon" }
                    }
                ]
            }
        ],
        "calendars": [
            {
                "name": "Family Schedule",
                "description": "Shared dates",
                "color": "blue",
                "timeZone": "America/Chicago",
                "events": [
                    {
                        "title": "Vet Visit",
                        "start": { "kind": "offsetDays", "days": 2 },
                        "startTime": "10:00",
                        "endTime": "11:00"
                    }
                ]
            }
        ],
        "folders": [
            {
                "name": "Receipts",
                "files": [
                    {
                        "kind": "pdf",
                        "fields": { "title": "Roof Invoice" },
                        "attachments": [
                            { "file": "invoice.pdf", "mimeType": "application/pdf" }
                        ]
                    }
                ]
            }
        ]
    })
}

pub(super) fn build_sample_continuity_source() -> MemoryAssetSource {
    let seed_json = sample_seed_json();

    let rosa_bytes = b"JPEG-ROSA-AVATAR-BYTES".to_vec();
    let car_bytes = b"JPEG-CAR-PHOTO-BYTES".to_vec();
    let title_bytes = b"%PDF-1.7-VEHICLE-TITLE".to_vec();
    let invoice_bytes = b"%PDF-1.7-ROOF-INVOICE".to_vec();
    let expectations_json = r#"{"schemaVersion":1}"#.to_owned();

    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_str(&seed_json) },
            { "path": "tearleads/expectations.json", "bytes": expectations_json.len(), "sha256": seed_digest_str(&expectations_json) },
            { "path": "tearleads/rosa.jpg", "bytes": rosa_bytes.len(), "sha256": seed_digest_bytes(&rosa_bytes) },
            { "path": "tearleads/car.jpg", "bytes": car_bytes.len(), "sha256": seed_digest_bytes(&car_bytes) },
            { "path": "tearleads/title.pdf", "bytes": title_bytes.len(), "sha256": seed_digest_bytes(&title_bytes) },
            { "path": "tearleads/invoice.pdf", "bytes": invoice_bytes.len(), "sha256": seed_digest_bytes(&invoice_bytes) }
        ]
    })
    .to_string();

    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert(
        "tearleads/expectations.json",
        expectations_json.into_bytes(),
    );
    src.insert("tearleads/rosa.jpg", rosa_bytes);
    src.insert("tearleads/car.jpg", car_bytes);
    src.insert("tearleads/title.pdf", title_bytes);
    src.insert("tearleads/invoice.pdf", invoice_bytes);
    src
}

#[test]
fn loads_valid_continuity_assets_and_projects_documents_folders_and_groups() {
    let mut source = build_sample_continuity_source();
    let loaded = load_continuity_assets(&mut source).unwrap();
    assert_eq!(loaded.spec.schema_version, 10);
    assert_eq!(loaded.dataset_sha256.len(), 64);
    let spec_dbg = format!("{:?}", loaded.spec);
    assert!(spec_dbg.contains("<redacted>"));
    assert!(!spec_dbg.contains(loaded.spec.identity_seed_phrase.as_str()));

    let docs = continuity_documents(&loaded.spec).unwrap();
    assert_eq!(docs.len(), 6);
    assert_eq!(docs.first().unwrap().key, "contact/0");
    assert_eq!(docs.get(2).unwrap().key, "note/0");
    assert_eq!(docs.get(3).unwrap().key, "file/0");
    // Multi-slot vehicle-photos has `multiple: Some(true)` whereas single slot title has `None`.
    let vehicle = docs.get(3).unwrap();
    assert_eq!(vehicle.attachments.first().unwrap().multiple, Some(true));
    assert_eq!(vehicle.attachments.get(1).unwrap().multiple, None);

    let folders = continuity_folders(&loaded.spec, "2026-04-01").unwrap();
    assert_eq!(folders.len(), 1);
    let household = folders.first().unwrap();
    assert_eq!(household.name, "Household");
    assert_eq!(household.notes.len(), 1);
    assert_eq!(household.files.len(), 1);
    assert_eq!(household.calendars.len(), 1);
    assert_eq!(household.folders.len(), 1);
    assert_eq!(
        household
            .folders
            .first()
            .unwrap()
            .files
            .first()
            .unwrap()
            .document
            .key,
        "folder/0/folder/0/file/0"
    );

    let groups = continuity_groups(&loaded.spec).unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups.first().unwrap().members.len(), 2);
}

#[test]
fn malformed_specs_are_strictly_rejected() {
    let invalid_cases: &[(&str, &str)] = &[
        (
            "wrong schemaVersion",
            r#"{"schemaVersion":8,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[]}"#,
        ),
        (
            "empty identitySeedPhrase",
            r#"{"schemaVersion":10,"identitySeedPhrase":"","contacts":[],"notes":[],"files":[]}"#,
        ),
        (
            "whitespace-only group name",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[],"groups":[{"name":"   ","members":[]}]}"#,
        ),
        (
            "unknown file kind",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[{"kind":"bogus"}]}"#,
        ),
        (
            "path traversal attachment",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[{"kind":"pdf","attachments":[{"file":"../secret.pdf","mimeType":"application/pdf"}]}]}"#,
        ),
        (
            "rows on non-row kind",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[{"kind":"passport","rows":[{"a":"b"}]}]}"#,
        ),
        (
            "text on non-text kind",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[{"kind":"passport","text":"nope"}]}"#,
        ),
        (
            "avatar on non-gallery kind",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[{"kind":"passport","attachments":[{"file":"p.jpg","mimeType":"image/jpeg","slot":"passport-image","avatar":true}]}]}"#,
        ),
        (
            "built-in group name",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"a","fields":{"firstName":"A","lastName":"B"}}],"notes":[],"files":[],"groups":[{"name":"Admins","members":["a"]}]}"#,
        ),
        (
            "nameless group member",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"a","fields":{"firstName":"A"}}],"notes":[],"files":[],"groups":[{"name":"Team","members":["a"]}]}"#,
        ),
        (
            "non-writer folder note addition",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"a","fields":{"firstName":"A","lastName":"B"}}],"notes":[],"files":[],"groups":[{"name":"Viewers","members":["a"]}],"folders":[{"name":"Docs","grants":[{"group":"Viewers","access":"read"}],"notes":[{"text":"Hi","additions":[{"author":"a","text":"nope"}]}]}]}"#,
        ),
        (
            "duplicate note addition author",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"a","fields":{"firstName":"A","lastName":"B"}}],"notes":[],"files":[],"groups":[{"name":"Writers","members":["a"]}],"folders":[{"name":"Docs","grants":[{"group":"Writers","access":"write"}],"notes":[{"text":"Hi","additions":[{"author":"a","text":"one"},{"author":"a","text":"two"}]}]}]}"#,
        ),
        (
            "non-fresh file addition field value",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[{"id":"a","fields":{"firstName":"A","lastName":"B"}}],"notes":[],"files":[],"groups":[{"name":"Writers","members":["a"]}],"folders":[{"name":"Docs","grants":[{"group":"Writers","access":"write"}],"files":[{"kind":"todo_list","fields":{"title":"Same"},"additions":[{"author":"a","fields":{"title":"Same"}}]}]}]}"#,
        ),
        (
            "invalid calendar color",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[],"folders":[{"name":"Cal","calendars":[{"name":"C","color":"magenta","timeZone":"UTC","events":[]}]}]}"#,
        ),
        (
            "invalid calendar repeat",
            r#"{"schemaVersion":10,"identitySeedPhrase":"ok","contacts":[],"notes":[],"files":[],"folders":[{"name":"Cal","calendars":[{"name":"C","color":"blue","timeZone":"UTC","events":[{"title":"E","start":{"kind":"offsetDays","days":1},"repeat":"hourly"}]}]}]}"#,
        ),
    ];

    for (label, raw) in invalid_cases {
        assert!(
            parse_seed_spec_json(raw).is_err(),
            "expected malformed spec case '{label}' to fail validation"
        );
    }
}

#[test]
fn manifest_tampering_and_missing_files_fail_asset_loading() {
    let mut src = build_sample_continuity_source();
    // Corrupt one asset byte without updating manifest.json.
    src.insert("tearleads/rosa.jpg", b"TAMPERED-BYTES".to_vec());
    assert!(load_continuity_assets(&mut src).is_err());

    // Missing manifest fails cleanly.
    let mut empty = MemoryAssetSource::new();
    assert!(load_continuity_assets(&mut empty).is_err());
}

#[test]
fn collaborative_note_and_file_addition_helpers_are_idempotent() {
    assert_eq!(
        append_note_addition("Line 1", "Line 2"),
        Some("Line 1\nLine 2".to_owned())
    );
    assert_eq!(append_note_addition("Line 1\nLine 2", "Line 2"), None);
    assert_eq!(append_note_addition("", "First"), Some("First".to_owned()));

    let mut current_fields = tearleads_core::canonical::StringMap::new();
    current_fields.insert("notes".to_owned(), "Final value".to_owned());

    let mut add1_fields = OrderedFields::new();
    add1_fields.insert("notes".to_owned(), "Earlier value".to_owned());
    let mut add2_fields = OrderedFields::new();
    add2_fields.insert("notes".to_owned(), "Final value".to_owned());
    let add1 = SeedFileAddition {
        author: "rosa".to_owned(),
        fields: Some(add1_fields),
        rows: None,
    };
    let add2 = SeedFileAddition {
        author: "mateo".to_owned(),
        fields: Some(add2_fields),
        rows: None,
    };
    // Because `add2` (a later addition) holds `"Final value"`, `add1` must NOT revert it.
    assert_eq!(
        pending_file_addition(&current_fields, &[], &add1, &[add2]),
        None
    );
}

#[test]
fn create_seeded_document_local_never_overwrites_existing_doc_with_different_seed_tag() {
    let dir = TempTestDir::new("seed-no-overwrite");
    let mut db = open_chacha_db(&dir, "no-overwrite.db", 37);
    let mut blobs = MemoryBlobStore::new();
    seed_container(&mut db, "root-1", "org-1", None, true);

    let original = SeedDocument {
        id: None,
        key: "note/0".to_owned(),
        kind: "note".to_owned(),
        text: Some("User-edited note content".to_owned()),
        fields: None,
        rows: None,
        row_ids: Vec::new(),
        attachments: Vec::new(),
        favorite: false,
        relative_dates: None,
    };
    let params = LocalSeedDocumentParams {
        local_id: "local-user-note",
        document_id: Some("doc-user-note"),
        container_id: "root-1",
        organization_id: "org-1",
        timestamp_iso: "2026-04-01T00:00:00.000Z",
    };
    let seed_note = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                     blobs: &mut MemoryBlobStore,
                     document: &SeedDocument,
                     seed_tag: &str,
                     timestamp_iso: &str| {
        create_seeded_document_local(
            db,
            blobs,
            &params,
            &SeedDocumentBuildInput {
                local_id: "local-user-note",
                document,
                attachments: &[],
                seed_tag: Some(seed_tag),
                signing_private_key: &[4_u8; 32],
                writer_user_id: "user-owner",
                timestamp_iso,
                runtime_peer_seed: None,
                strict_validation: true,
            },
        )
        .unwrap()
    };
    let created = seed_note(
        &mut db,
        &mut blobs,
        &original,
        "user-tag-v1",
        "2026-04-01T00:00:00.000Z",
    );
    assert!(matches!(created, LocalSeedDocumentOutcome::Created { .. }));
    let before_cp = get_history_checkpoint(&mut db, "documents", "local-user-note")
        .unwrap()
        .unwrap();

    // Re-seeding with a DIFFERENT seedTag and body must skip and preserve user content.
    let replacement = SeedDocument {
        text: Some("SHOULD NOT OVERWRITE".to_owned()),
        ..original
    };
    let second = seed_note(
        &mut db,
        &mut blobs,
        &replacement,
        "different-seed-tag-v2",
        "2026-04-02T00:00:00.000Z",
    );
    assert!(matches!(
        second,
        LocalSeedDocumentOutcome::SkippedExisting { .. }
    ));
    let after_cp = get_history_checkpoint(&mut db, "documents", "local-user-note")
        .unwrap()
        .unwrap();
    assert_eq!(after_cp.snapshot, before_cp.snapshot);
    assert_eq!(after_cp.revision, before_cp.revision);
}
