//! Schema-v9 folder icon & `primaryDocumentId` preservation, synced v8 CRDT
//! backfill, and local verification regression tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::documents::upsert_document;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{list_document_attachments, read_raw_structured_fields};
use crate::crdt::{create_document_with_peer_id, encode_version_vector};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DocumentSessionEdit, refresh_container_projection_from_metadata,
    rename_container, set_container_primary_document,
};
use crate::sync::RecordWriter;
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::TestRng;

use super::deterministic::{derive_stable_document_id, seed_folder_id, seed_local_id};
use super::tests_v9::build_v9_showcase_source;
use super::tests_v9_helpers::{
    V9LocalHarness, apply_v9_session_edit, read_container_meta_string, save_v9_doc_checkpoint,
    seed_v8_family_folder, v9_base_doc_record, v9_local_input, v9_verify_input,
};
use super::tests_v9_owner_merge::{build_owner_rows_source, owner_input, owner_verify};

struct ShowcaseFamilyMomFixture {
    harness: V9LocalHarness,
    key: [u8; 32],
    source: super::spec::MemoryAssetSource,
    report: super::runner::SeedContinuityLocalReport,
    family_id: String,
    mom_id: String,
}

fn seed_showcase_and_family_mom(
    dir_name: &str,
    db_name: &str,
    db_seed: u8,
    key_byte: u8,
    peer_seed: &str,
) -> ShowcaseFamilyMomFixture {
    let (mut harness, key) = V9LocalHarness::new(dir_name, db_name, db_seed, key_byte);
    let mut source = build_v9_showcase_source();
    let input = v9_local_input(&key, peer_seed);
    let report = harness.seed(&mut source, &input);
    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    let mom_id = seed_folder_id(&key, &family_id, "Mom").unwrap();
    ShowcaseFamilyMomFixture {
        harness,
        key,
        source,
        report,
        family_id,
        mom_id,
    }
}

#[test]
fn local_seed_preserves_customised_folder_icon_and_primary_document_and_verifies() {
    let ShowcaseFamilyMomFixture {
        harness: mut h,
        key,
        mut source,
        report,
        family_id,
        mom_id,
    } = seed_showcase_and_family_mom(
        "seed-v9-custom-folder-verify",
        "custom-folder.db",
        84,
        44,
        "device-seed-custom-folder",
    );
    let input = v9_local_input(&key, "device-seed-custom-folder");

    // User customises Family's icon and swaps Mom's primaryDocumentId from rosa-reyes
    // to another document linked into Mom (health-policy).
    let health_local = seed_local_id(&key, "root-1", &report.dataset_sha256, "file/0").unwrap();
    let health_doc_id = derive_stable_document_id(&health_local);
    // Simulate `health-policy` finishing sync before user sets it as Mom's primary document.
    let mut health_row =
        tearleads_client::repos::documents::get_document(&mut h.db, "documents", &health_local)
            .unwrap()
            .unwrap();
    health_row.document_id = Some(health_doc_id.clone());
    upsert_document(&mut h.db, &health_row).unwrap();
    let _ = tearleads_client::ports::StoragePort::exec(
        &mut h.db,
        &tearleads_client::ports::SqlQuery {
            sql: r#"UPDATE "document_projection" SET document_id = ?1 WHERE local_id = ?2"#
                .to_owned(),
            bindings: vec![
                tearleads_client::ports::SqlValue::Text(health_doc_id.clone()),
                tearleads_client::ports::SqlValue::Text(health_local.clone()),
            ],
        },
    )
    .unwrap();
    tearleads_client::repos::documents::replace_document_container_links(
        &mut h.db,
        &health_doc_id,
        &["root-1", mom_id.as_str()],
        "2026-04-01T12:00:00.000Z",
    )
    .unwrap();
    let mut fam = get_container(&mut h.db, &family_id).unwrap().unwrap();
    fam.icon = Some("theme:star".to_owned());
    upsert_container(&mut h.db, &fam).unwrap();
    let mut rng = TestRng(84);
    let _ = set_container_primary_document(
        &mut h.db,
        &mut rng,
        &mom_id,
        Some(&health_doc_id),
        &RecordWriter {
            peer_id: 84,
            peer_salt: None,
            new_row_salt: None,
        },
        None,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();

    // Reseed must keep both user customisations and pass verify_seed_local.
    let _ = h.seed(&mut source, &input);
    assert_eq!(
        get_container(&mut h.db, &family_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:star")
    );
    assert_eq!(
        read_container_meta_string(&mut h.db, &mom_id, "primaryDocumentId").as_deref(),
        Some(health_doc_id.as_str())
    );
    let _ = h.verify(&mut source, &v9_verify_input(&key));
}

#[test]
fn local_seed_backfills_synced_v8_folder_icon_via_container_metadata_crdt() {
    let (mut h, key) = V9LocalHarness::new("seed-v9-synced-v8-icon", "synced-v8-icon.db", 85, 45);

    // Pre-seed a synced v8 Family folder with metadata_document_id and no icon.
    let family_id = seed_v8_family_folder(
        &mut h.db,
        &key,
        Some("meta-family-1".to_owned()),
        Some("2026-01-01T00:00:00.000Z"),
    );
    let meta_doc = create_document_with_peer_id(85).unwrap();
    meta_doc
        .get_map("container")
        .insert("displayName", "Family")
        .unwrap();
    meta_doc.commit();
    let meta_vv = encode_version_vector(&meta_doc);
    let mut record = v9_base_doc_record(
        CONTAINER_METADATA_APP_KIND,
        &family_id,
        Some("meta-family-1".to_owned()),
        meta_vv.clone(),
        "2026-01-01T00:00:00.000Z",
    );
    record.access_state_hash = Some("hash-meta-1".to_owned());
    record.last_commit_lsn = Some("0/1".to_owned());
    record.pending_base_version = Some(meta_vv.clone());
    record.committed_version = Some(meta_vv);
    upsert_document(&mut h.db, &record).unwrap();
    save_v9_doc_checkpoint(
        &mut h.db,
        CONTAINER_METADATA_APP_KIND,
        &family_id,
        &meta_doc,
        "rev-meta-1",
        "2026-01-01T00:00:00.000Z",
    );

    let mut source = build_v9_showcase_source();
    let input = v9_local_input(&key, "device-seed-synced-v8-icon");
    let _ = h.seed(&mut source, &input);
    assert_eq!(
        get_container(&mut h.db, &family_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:users")
    );
    assert_eq!(
        list_queued_history_updates(&mut h.db, CONTAINER_METADATA_APP_KIND, &family_id)
            .unwrap()
            .len(),
        1,
        "synced v8 folder icon backfill must queue a durable container-metadata CRDT delta"
    );
    assert_eq!(
        read_container_meta_string(&mut h.db, &family_id, "icon").as_deref(),
        Some("theme:users")
    );
}

#[test]
fn local_seed_folder_icon_survives_rename_and_projection_refresh() {
    let ShowcaseFamilyMomFixture {
        harness: mut h,
        family_id,
        mom_id,
        ..
    } = seed_showcase_and_family_mom(
        "seed-v9-icon-survives-rename",
        "icon-rename.db",
        86,
        46,
        "device-seed-icon-rename",
    );
    let writer = RecordWriter {
        peer_id: 86,
        peer_salt: None,
        new_row_salt: None,
    };
    let mut rng = TestRng(86);

    // Renaming a newly seeded folder and one with primaryDocument must preserve their icons.
    let renamed_fam = rename_container(
        &mut h.db,
        &mut rng,
        &family_id,
        "Family Renamed",
        &writer,
        None,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(renamed_fam.icon.as_deref(), Some("theme:users"));
    let renamed_mom = rename_container(
        &mut h.db,
        &mut rng,
        &mom_id,
        "Mom Care",
        &writer,
        None,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(renamed_mom.icon.as_deref(), Some("theme:user"));
    assert!(
        read_container_meta_string(&mut h.db, &mom_id, "primaryDocumentId").is_some(),
        "primaryDocumentId must survive rename"
    );

    for (folder_id, expected_icon) in [(&family_id, "theme:users"), (&mom_id, "theme:user")] {
        let _ = refresh_container_projection_from_metadata(
            &mut h.db,
            folder_id,
            86,
            "2026-04-03T00:00:00.000Z",
        )
        .unwrap();
        assert_eq!(
            get_container(&mut h.db, folder_id)
                .unwrap()
                .unwrap()
                .icon
                .as_deref(),
            Some(expected_icon)
        );
    }
}

#[test]
fn local_seed_v8_backfilled_icon_survives_rename() {
    let (mut h, key) = V9LocalHarness::new(
        "seed-v9-local-v8-backfill-rename",
        "local-v8-backfill.db",
        87,
        46,
    );
    let family_id = seed_v8_family_folder(&mut h.db, &key, None, None);
    let mut source = build_v9_showcase_source();
    let input = v9_local_input(&key, "device-seed-icon-rename");
    let _ = h.seed(&mut source, &input);
    let writer = RecordWriter {
        peer_id: 87,
        peer_salt: None,
        new_row_salt: None,
    };
    let mut rng = TestRng(87);
    let renamed_v8 = rename_container(
        &mut h.db,
        &mut rng,
        &family_id,
        "Household",
        &writer,
        None,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(renamed_v8.icon.as_deref(), Some("theme:users"));
}

#[test]
fn local_seed_owner_merge_respects_removed_portrait_and_cleared_field_across_reseeds() {
    let (mut h, key) = V9LocalHarness::new("seed-v9-owner-portrait", "owner-portrait.db", 97, 57);
    let self_local = "self_contact_v1_portraitfp";

    let mut src_v1 = build_owner_rows_source(&json!([]), &json!([]), "maya@reyes.example");
    let input = owner_input(&key, self_local);
    let _ = h.seed(&mut src_v1, &input);

    // User removes the seeded portrait (clearing `avatarPhotoSlotId`) and clears `email`.
    let mut clear_patch = StringMap::new();
    clear_patch.insert("avatarPhotoSlotId".to_owned(), None);
    clear_patch.insert("email".to_owned(), None);
    apply_v9_session_edit(
        &mut h.db,
        self_local,
        &h.contacts_id,
        97,
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::RemoveAttachments {
                slot_ids: vec!["contact-photos:portrait".to_owned()],
            },
            DocumentSessionEdit::PatchFields { patch: clear_patch },
        ]),
    );

    // 1. Same-tag reseed must not revive portrait or cleared fields, and verify passes.
    assert_eq!(h.seed(&mut src_v1, &input).attachments_written, 0);
    assert_eq!(
        h.verify(&mut src_v1, &owner_verify(&key, self_local))
            .attachments_verified,
        0
    );

    // 2. Changed-tag reseed must NOT refill dangling `avatarPhotoSlotId` or cleared `email`.
    let mut src_v2 = build_owner_rows_source(&json!([]), &json!([]), "maya.v2@reyes.example");
    assert_eq!(h.seed(&mut src_v2, &input).attachments_written, 0);
    let recon = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
    assert_eq!(list_document_attachments(&recon.doc).len(), 0);
    let fields = read_raw_structured_fields(&recon.doc);
    assert!(fields.get("avatarPhotoSlotId").is_none());
    assert!(fields.get("email").is_none());
    assert_eq!(
        h.verify(&mut src_v2, &owner_verify(&key, self_local))
            .attachments_verified,
        0
    );
}
