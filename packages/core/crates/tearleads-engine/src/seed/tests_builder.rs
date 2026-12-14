#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::projectors::ALL_REGISTERED_DOCUMENT_KINDS;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{DocumentSyncFailure, get_document, upsert_document};
use tearleads_client::repos::history::get_history_checkpoint;
use tearleads_core::canonical::StringMap;

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::{
    list_document_rows, read_document_text, write_structured_fields,
};
use crate::crdt::{decode_base64, import_snapshot};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db, seed_container};

use super::deterministic::{seed_folder_id, seed_local_id};
use super::document_builder::{SeedDocumentBuildInput, build_seeded_loro_document};
use super::documents::{
    SeedDocument, continuity_documents, continuity_seed_tag, prepare_continuity_attachments,
    with_continuity_avatar,
};
use super::ordered_json::OrderedFields;
use super::runner::{SeedContinuityLocalInput, founding_seed_matches, seed_continuity_local};
use super::spec::load_continuity_assets;
use super::tests_spec::build_sample_continuity_source;

fn fields_from(pairs: &[(&str, &str)]) -> Option<OrderedFields> {
    if pairs.is_empty() {
        return None;
    }
    let mut out = OrderedFields::new();
    for (k, v) in pairs {
        out.insert((*k).to_owned(), (*v).to_owned());
    }
    Some(out)
}

fn rows_from(list: &[&[(&str, &str)]]) -> Option<Vec<OrderedFields>> {
    if list.is_empty() {
        return None;
    }
    Some(
        list.iter()
            .map(|pairs| fields_from(pairs).unwrap_or_default())
            .collect(),
    )
}

type KindPayload = (
    Option<String>,
    Option<OrderedFields>,
    Option<Vec<OrderedFields>>,
);

fn identity_and_health_payload(kind: &str) -> Option<KindPayload> {
    Some(match kind {
        "note" => (Some("Sample note body".to_owned()), None, None),
        "contact" => (
            None,
            fields_from(&[("firstName", "Ada"), ("lastName", "Lovelace")]),
            rows_from(&[&[("recordType", "email"), ("value", "ada@example.test")]]),
        ),
        "drivers_license" => (
            None,
            fields_from(&[
                ("fullName", "Ada Lovelace"),
                ("licenseNumber", "DL-12345"),
                ("issuingState", "TX"),
                ("expirationDate", "2030-05-01"),
            ]),
            None,
        ),
        "credit_card" => (
            None,
            fields_from(&[
                ("cardholderName", "Ada Lovelace"),
                ("issuer", "Example Bank"),
                ("lastFourDigits", "4242"),
                ("expirationMonth", "08"),
                ("expirationYear", "2029"),
            ]),
            None,
        ),
        "passport" => (
            None,
            fields_from(&[
                ("fullName", "Ada Lovelace"),
                ("passportNumber", "P9876543"),
                ("issuingCountry", "US"),
                ("expirationDate", "2032-01-15"),
            ]),
            None,
        ),
        "birth_certificate" => (
            None,
            fields_from(&[
                ("fullName", "Ada Lovelace"),
                ("dateOfBirth", "1990-06-15"),
                ("placeOfBirth", "Austin, TX"),
            ]),
            None,
        ),
        "insurance_policy" => (
            None,
            fields_from(&[
                ("provider", "Acme Health"),
                ("policyNumber", "POL-7788"),
                ("policyType", "health"),
            ]),
            None,
        ),
        "license" => (
            None,
            fields_from(&[
                ("title", "Professional Engineer"),
                ("licenseNumber", "PE-4455"),
            ]),
            None,
        ),
        "env_file" => (
            None,
            fields_from(&[("environment", "staging"), ("serviceName", "api")]),
            rows_from(&[&[("key", "PORT"), ("value", "3000")]]),
        ),
        "passcode" => (
            None,
            fields_from(&[("title", "Front Door"), ("passcode", "4829")]),
            None,
        ),
        _ => return None,
    })
}

fn property_and_file_payload(kind: &str) -> KindPayload {
    match kind {
        "blood_pressure" => (
            None,
            fields_from(&[("notes", "Morning log")]),
            rows_from(&[&[
                ("measuredAt", "2026-04-01T07:30:00Z"),
                ("systolic", "118"),
                ("diastolic", "76"),
                ("pulse", "62"),
            ]]),
        ),
        "eyeglass_prescription" => (
            None,
            fields_from(&[
                ("provider", "Dr. Vision"),
                ("examDate", "2026-02-10"),
                ("odSphere", "-1.25"),
                ("osSphere", "-1.50"),
            ]),
            None,
        ),
        "medication" => (
            None,
            fields_from(&[
                ("medicationName", "Vitamin D3"),
                ("dosage", "2000 IU"),
                ("frequency", "Daily"),
            ]),
            None,
        ),
        "weight" => (
            None,
            fields_from(&[("displayUnit", "lb")]),
            rows_from(&[&[("measuredAt", "2026-04-01T07:30:00Z"), ("value", "165.5")]]),
        ),
        "todo_list" => (
            None,
            fields_from(&[("title", "Errands")]),
            rows_from(&[&[("title", "Pick up mail"), ("status", "open")]]),
        ),
        "calendar" => (
            None,
            fields_from(&[
                ("calendarName", "Personal"),
                ("color", "blue"),
                ("timeZone", "UTC"),
            ]),
            rows_from(&[&[
                ("title", "Dentist"),
                ("startDate", "2026-04-04"),
                ("endDate", "2026-04-04"),
                ("allDay", "false"),
                ("startTime", "09:00"),
                ("endTime", "10:00"),
            ]]),
        ),
        "tool" => (
            None,
            fields_from(&[("name", "Torque Wrench"), ("brand", "Tekton")]),
            None,
        ),
        "appliance" => (
            None,
            fields_from(&[("name", "Washer"), ("brand", "Bosch")]),
            None,
        ),
        "vehicle" => (
            None,
            fields_from(&[("make", "Toyota"), ("model", "RAV4"), ("year", "2024")]),
            None,
        ),
        "json_file" => (
            Some("{\"version\":1}".to_owned()),
            fields_from(&[("fileName", "settings.json")]),
            None,
        ),
        "image" => (None, fields_from(&[("title", "Sunset.jpg")]), None),
        "audio" => (None, fields_from(&[("title", "Voice Memo.m4a")]), None),
        "video" => (None, fields_from(&[("title", "Clip.mp4")]), None),
        "pdf" => (None, fields_from(&[("title", "Manual.pdf")]), None),
        "generic_file" => (None, fields_from(&[("title", "Archive.zip")]), None),
        "organization_profile" => (
            None,
            fields_from(&[("displayName", "Acme Corp"), ("handle", "acme")]),
            None,
        ),
        other => panic!("unhandled registered kind in test: {other}"),
    }
}

fn valid_seed_doc_for_kind(kind: &str) -> SeedDocument {
    let (text, fields, rows) =
        identity_and_health_payload(kind).unwrap_or_else(|| property_and_file_payload(kind));
    SeedDocument {
        key: format!("kind/{kind}"),
        kind: kind.to_owned(),
        text,
        fields,
        rows,
        attachments: Vec::new(),
        relative_dates: None,
    }
}

#[test]
fn builds_and_projects_all_26_registered_document_kinds_with_zero_issues() {
    assert_eq!(ALL_REGISTERED_DOCUMENT_KINDS.len(), 26);
    let key = [7_u8; 32];

    for kind in ALL_REGISTERED_DOCUMENT_KINDS {
        let doc_spec = valid_seed_doc_for_kind(kind);
        let tag = continuity_seed_tag(&doc_spec, &[]);
        let build_input = SeedDocumentBuildInput {
            local_id: &format!("local-{kind}"),
            document: &doc_spec,
            attachments: &[],
            seed_tag: Some(&tag),
            signing_private_key: &key,
            writer_user_id: "user-ada",
            timestamp_iso: "2026-04-01T00:00:00.000Z",
            strict_validation: true,
        };
        if *kind == "note" {
            let dbg = format!("{build_input:?}");
            assert!(dbg.contains("<redacted>"));
            assert!(!dbg.contains("[7, 7, 7"));
        }
        let built = build_seeded_loro_document(&build_input)
            .unwrap_or_else(|err| panic!("kind {kind} failed strict seeding: {err}"));

        assert_eq!(built.projected.document_kind, *kind);
        assert!(
            built.projected.field_validation_issues.is_empty(),
            "kind {kind} reported unexpected issues: {:?}",
            built.projected.field_validation_issues
        );
        assert_ne!(built.snapshot.len(), 0);
        assert_ne!(built.updates.len(), 0);
        assert!(founding_seed_matches(&built.doc, &doc_spec, &tag, &[]));
        if *kind == "contact" {
            let patch =
                StringMap::from([("unexpectedExtra".to_owned(), Some("tamper".to_owned()))]);
            write_structured_fields(&built.doc, &patch).unwrap();
            assert!(!founding_seed_matches(&built.doc, &doc_spec, &tag, &[]));
        }
    }
}

#[test]
fn strict_builder_rejects_projector_validation_errors() {
    let bad_calendar = SeedDocument {
        key: "bad/cal".to_owned(),
        kind: "calendar".to_owned(),
        text: None,
        fields: fields_from(&[("name", "Broken"), ("color", "not-a-hex-color")]),
        rows: None,
        attachments: Vec::new(),
        relative_dates: None,
    };
    let err = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id: "local-bad-cal",
        document: &bad_calendar,
        attachments: &[],
        seed_tag: None,
        signing_private_key: &[3_u8; 32],
        writer_user_id: "user-ada",
        timestamp_iso: "2026-04-01T00:00:00.000Z",
        strict_validation: true,
    })
    .unwrap_err();
    assert!(
        matches!(err, super::SeedError::ProjectorValidation { .. }),
        "expected ProjectorValidation, got {err:?}"
    );
}

fn assert_local_additions_persisted(
    db: &mut impl tearleads_client::ports::StoragePort,
    key: &[u8; 32],
    dataset_sha256: &str,
) {
    let note_local_id = seed_local_id(key, "root-1", dataset_sha256, "folder/0/note/0").unwrap();
    let note_cp = get_history_checkpoint(db, "documents", &note_local_id)
        .unwrap()
        .unwrap();
    let note_row = get_document(db, "documents", &note_local_id)
        .unwrap()
        .unwrap();
    assert_eq!(note_row.snapshot_end_version, note_cp.end_version_vector);
    assert_eq!(
        note_row.pending_base_version.as_deref(),
        Some(note_cp.end_version_vector.as_str())
    );
    let note_doc = loro::LoroDoc::new();
    import_snapshot(&note_doc, &decode_base64(&note_cp.snapshot).unwrap()).unwrap();
    assert_eq!(read_document_text(&note_doc), "Groceries\n- Milk\n- Coffee");

    let file_local_id = seed_local_id(key, "root-1", dataset_sha256, "folder/0/file/0").unwrap();
    let file_cp = get_history_checkpoint(db, "documents", &file_local_id)
        .unwrap()
        .unwrap();
    let file_doc = loro::LoroDoc::new();
    import_snapshot(&file_doc, &decode_base64(&file_cp.snapshot).unwrap()).unwrap();
    let rows = list_document_rows(&file_doc);
    assert!(rows.len() >= 2);
    assert!(rows.iter().all(|r| r.created_by == "user-owner"));
}

#[test]
fn local_seeding_is_idempotent_respects_purged_and_moved_folders_and_additions() {
    let dir = TempTestDir::new("seed-local-idem");
    let mut db = open_chacha_db(&dir, "local.db", 11);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let mut source = build_sample_continuity_source();
    let key = [9_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);

    let input = SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-owner",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: Some(&[10_u8; 32]),
        reference_date: Some("2026-04-01"),
        apply_member_additions: true,
    };

    let first = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    // 6 top-level + 3 in Household (note, file, calendar) + 1 in Receipts = 10 documents.
    assert_eq!(first.documents_created, 10);
    assert_eq!(first.documents_skipped_existing, 0);
    assert_eq!(first.folders_created, 2);
    assert_eq!(first.attachments_written, 4);
    assert_eq!(first.note_additions_applied, 1);
    assert_eq!(first.file_additions_applied, 2);

    let loaded = load_continuity_assets(&mut source).unwrap();
    assert_local_additions_persisted(&mut db, &key, &loaded.dataset_sha256);

    // Re-running must be 100% idempotent (0 created, 10 skipped, 0 additions re-applied).
    let second = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    assert_eq!(second.documents_created, 0);
    assert_eq!(second.documents_skipped_existing, 10);
    assert_eq!(second.folders_created, 0);
    assert_eq!(second.folders_existing, 2);
    assert_eq!(second.note_additions_applied, 0);
    assert_eq!(second.file_additions_applied, 0);

    // Mark one top-level note `remotely_purged` and move `Household` to another parent.
    let top_note_id = seed_local_id(&key, "root-1", &loaded.dataset_sha256, "note/0").unwrap();
    let mut purged_row = get_document(&mut db, "documents", &top_note_id)
        .unwrap()
        .unwrap();
    purged_row.sync_failure = DocumentSyncFailure::RemotelyPurged {
        message: "purged".to_owned(),
        attempted_at: "2026-04-01T00:00:00.000Z".to_owned(),
    };
    upsert_document(&mut db, &purged_row).unwrap();

    let household_id = seed_folder_id(&key, "root-1", "Household").unwrap();
    upsert_container(
        &mut db,
        &ContainerRecord {
            id: household_id,
            organization_id: "org-1".to_owned(),
            parent_id: Some("other-parent".to_owned()),
            system_slot: None,
            metadata_document_id: None,
            effective_access_level: "admin".to_owned(),
            display_name: Some("Household".to_owned()),
            icon: None,
            root_lane_member: false,
            local_created_at: "2026-04-01T00:00:00.000Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )
    .unwrap();

    let third = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    assert_eq!(third.documents_skipped_purged, 1);
    assert_eq!(third.folders_left, 1);
    // Contact avatar slot matches `founding_seed_matches`.
    let docs = continuity_documents(&loaded.spec).unwrap();
    let vehicle = docs.get(3).unwrap();
    let veh_local = seed_local_id(&key, "root-1", &loaded.dataset_sha256, &vehicle.key).unwrap();
    let prep =
        prepare_continuity_attachments(&veh_local, vehicle, &loaded.manifest_entries, &mut source)
            .unwrap();
    let veh_avatar = with_continuity_avatar(vehicle, &prep);
    assert!(
        veh_avatar
            .fields
            .as_ref()
            .and_then(|f| f.get("avatarPhotoSlotId"))
            .is_some_and(|slot| slot.starts_with("vehicle-photos:"))
    );
}

#[test]
fn local_seeding_skips_member_additions_on_remotely_purged_folder_docs() {
    let dir = TempTestDir::new("seed-local-purged-adds");
    let mut db = open_chacha_db(&dir, "purged-adds.db", 13);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let mut source = build_sample_continuity_source();
    let key = [12_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);

    // First seed without member additions so the folder note has founding content only.
    let base_input = SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-owner",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: Some(&[13_u8; 32]),
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
    };
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &base_input).unwrap();

    // Mark the folder note (which has a member addition) as `remotely_purged`.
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

    // Re-running with `apply_member_additions: true` must leave the purged note untouched.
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
