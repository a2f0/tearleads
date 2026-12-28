//! Schema-v9 folder icon & `primaryDocumentId` preservation, synced v8 CRDT
//! backfill, and local verification regression tests.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, list_queued_history_updates, save_history_checkpoint_cas,
};

use crate::blobs::MemoryBlobStore;
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector,
    export_full_history_snapshot,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, refresh_container_projection_from_metadata, rename_container,
    set_container_primary_document,
};
use crate::sync::RecordWriter;
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::deterministic::{
    derive_stable_document_id, seed_folder_id, seed_local_id, seed_system_container_id,
};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, seed_continuity_local};
use super::tests_v9::build_v9_showcase_source;
use super::verify::{VerifySeedLocalInput, verify_seed_local};

fn read_meta_string(
    db: &mut impl tearleads_client::ports::StoragePort,
    folder_id: &str,
    field: &str,
) -> Option<String> {
    let recon =
        reconstruct_document_from_storage(db, CONTAINER_METADATA_APP_KIND, folder_id, 1).unwrap();
    match recon.doc.get_map("container").get(field) {
        Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s))) => Some((*s).clone()),
        _ => None,
    }
}

fn local_v9_input<'a>(key: &'a [u8; 32], seed: &'a str) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: key,
        epoch1_user_encryption_secret_key: None,
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
        runtime_peer_seed: Some(seed),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    }
}

#[test]
fn local_seed_preserves_customised_folder_icon_and_primary_document_and_verifies() {
    let dir = TempTestDir::new("seed-v9-custom-folder-verify");
    let mut db = open_chacha_db(&dir, "custom-folder.db", 84);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [44_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    let mut source = build_v9_showcase_source();
    let input = local_v9_input(&key, "device-seed-custom-folder");
    let report = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    // User customises Family's icon and swaps Mom's primaryDocumentId from rosa-reyes
    // to another document linked into Mom (health-policy).
    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    let mom_id = seed_folder_id(&key, &family_id, "Mom").unwrap();
    let health_local = seed_local_id(&key, "root-1", &report.dataset_sha256, "file/0").unwrap();
    let health_doc_id = derive_stable_document_id(&health_local);
    // Simulate `health-policy` finishing sync before user sets it as Mom's primary document.
    let mut health_row =
        tearleads_client::repos::documents::get_document(&mut db, "documents", &health_local)
            .unwrap()
            .unwrap();
    health_row.document_id = Some(health_doc_id.clone());
    upsert_document(&mut db, &health_row).unwrap();
    let _ = tearleads_client::ports::StoragePort::exec(
        &mut db,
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
        &mut db,
        &health_doc_id,
        &["root-1", mom_id.as_str()],
        "2026-04-01T12:00:00.000Z",
    )
    .unwrap();
    let mut fam = get_container(&mut db, &family_id).unwrap().unwrap();
    fam.icon = Some("theme:star".to_owned());
    upsert_container(&mut db, &fam).unwrap();
    let mut rng = TestRng(84);
    let _ = set_container_primary_document(
        &mut db,
        &mut rng,
        &mom_id,
        Some(&health_doc_id),
        &RecordWriter {
            peer_id: 84,
            new_row_salt: None,
        },
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();

    // Reseed must keep both user customisations and pass verify_seed_local.
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    assert_eq!(
        get_container(&mut db, &family_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:star")
    );
    assert_eq!(
        read_meta_string(&mut db, &mom_id, "primaryDocumentId").as_deref(),
        Some(health_doc_id.as_str())
    );
    let _ = verify_seed_local(
        &mut db,
        &mut blobs,
        &mut source,
        &VerifySeedLocalInput {
            root_id: "root-1",
            writer_user_id: "user-maya",
            signing_private_key: &key,
            epoch1_user_encryption_secret_key: None,
            verify_folders_reference_date: Some("2026-04-01"),
            expect_member_additions: false,
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        },
    )
    .unwrap();
}

#[test]
fn local_seed_backfills_synced_v8_folder_icon_via_container_metadata_crdt() {
    let dir = TempTestDir::new("seed-v9-synced-v8-icon");
    let mut db = open_chacha_db(&dir, "synced-v8-icon.db", 85);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [45_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    // Pre-seed a synced v8 Family folder with metadata_document_id and no icon.
    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    upsert_container(
        &mut db,
        &ContainerRecord {
            id: family_id.clone(),
            organization_id: "org-1".to_owned(),
            parent_id: Some("root-1".to_owned()),
            system_slot: None,
            metadata_document_id: Some("meta-family-1".to_owned()),
            effective_access_level: "admin".to_owned(),
            display_name: Some("Family".to_owned()),
            icon: None,
            root_lane_member: false,
            local_created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            local_updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
            server_created_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
            server_updated_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
        },
    )
    .unwrap();
    let meta_doc = create_document_with_peer_id(85).unwrap();
    meta_doc
        .get_map("container")
        .insert("displayName", "Family")
        .unwrap();
    let meta_snap = export_full_history_snapshot(&meta_doc).unwrap();
    let meta_vv = encode_version_vector(&meta_doc);
    upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: family_id.clone(),
            document_id: Some("meta-family-1".to_owned()),
            access_epoch: 1,
            access_state_hash: Some("hash-meta-1".to_owned()),
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: Some("0/1".to_owned()),
            pending_base_version: Some(meta_vv.clone()),
            pull_continuation: None,
            peer_salt: None,
            committed_version: Some(meta_vv.clone()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: meta_vv.clone(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    assert!(
        save_history_checkpoint_cas(
            &mut db,
            &DocumentHistoryCheckpoint {
                app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
                local_id: family_id.clone(),
                snapshot: encode_base64(&meta_snap),
                end_version_vector: meta_vv,
                revision: "rev-meta-1".to_owned(),
                updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
            },
            None,
        )
        .unwrap()
    );

    let mut source = build_v9_showcase_source();
    let input = local_v9_input(&key, "device-seed-synced-v8-icon");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    assert_eq!(
        get_container(&mut db, &family_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:users")
    );
    assert_eq!(
        list_queued_history_updates(&mut db, CONTAINER_METADATA_APP_KIND, &family_id)
            .unwrap()
            .len(),
        1,
        "synced v8 folder icon backfill must queue a durable container-metadata CRDT delta"
    );
    assert_eq!(
        read_meta_string(&mut db, &family_id, "icon").as_deref(),
        Some("theme:users")
    );
}

#[test]
fn local_seed_folder_icon_survives_rename_and_projection_refresh() {
    let dir = TempTestDir::new("seed-v9-icon-survives-rename");
    let mut db = open_chacha_db(&dir, "icon-rename.db", 86);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [46_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    let mut source = build_v9_showcase_source();
    let input = local_v9_input(&key, "device-seed-icon-rename");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    let mom_id = seed_folder_id(&key, &family_id, "Mom").unwrap();
    let writer = RecordWriter {
        peer_id: 86,
        new_row_salt: None,
    };
    let mut rng = TestRng(86);

    // Renaming a newly seeded folder and one with primaryDocument must preserve their icons.
    let renamed_fam = rename_container(
        &mut db,
        &mut rng,
        &family_id,
        "Family Renamed",
        &writer,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(renamed_fam.icon.as_deref(), Some("theme:users"));
    let renamed_mom = rename_container(
        &mut db,
        &mut rng,
        &mom_id,
        "Mom Care",
        &writer,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(renamed_mom.icon.as_deref(), Some("theme:user"));
    assert!(
        read_meta_string(&mut db, &mom_id, "primaryDocumentId").is_some(),
        "primaryDocumentId must survive rename"
    );

    let _ = refresh_container_projection_from_metadata(
        &mut db,
        &family_id,
        86,
        "2026-04-03T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(
        get_container(&mut db, &family_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:users")
    );
    let _ = refresh_container_projection_from_metadata(
        &mut db,
        &mom_id,
        86,
        "2026-04-03T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(
        get_container(&mut db, &mom_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:user")
    );
}

#[test]
fn local_seed_v8_backfilled_icon_survives_rename() {
    let dir = TempTestDir::new("seed-v9-local-v8-backfill-rename");
    let mut db = open_chacha_db(&dir, "local-v8-backfill.db", 87);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [46_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);
    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    upsert_container(
        &mut db,
        &ContainerRecord {
            id: family_id.clone(),
            organization_id: "org-1".to_owned(),
            parent_id: Some("root-1".to_owned()),
            system_slot: None,
            metadata_document_id: None,
            effective_access_level: "admin".to_owned(),
            display_name: Some("Family".to_owned()),
            icon: None,
            root_lane_member: false,
            local_created_at: "2026-01-01T00:00:00.000Z".to_owned(),
            local_updated_at: "2026-01-01T00:00:00.000Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )
    .unwrap();
    let mut source = build_v9_showcase_source();
    let input = local_v9_input(&key, "device-seed-icon-rename");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    let writer = RecordWriter {
        peer_id: 87,
        new_row_salt: None,
    };
    let mut rng = TestRng(87);
    let renamed_v8 = rename_container(
        &mut db,
        &mut rng,
        &family_id,
        "Household",
        &writer,
        "2026-04-02T00:00:00.000Z",
    )
    .unwrap();
    assert_eq!(renamed_v8.icon.as_deref(), Some("theme:users"));
}

#[test]
fn local_seed_owner_merge_respects_removed_portrait_and_cleared_field_across_reseeds() {
    use serde_json::json;
    use tearleads_core::canonical::StringMap;

    use crate::crdt::document_shape::{list_document_attachments, read_raw_structured_fields};
    use crate::editing::DocumentSessionEdit;

    use super::tests_v9_owner_merge::{
        apply_owner_session_edit, build_owner_rows_source, owner_input, owner_verify,
    };

    let dir = TempTestDir::new("seed-v9-owner-portrait");
    let mut db = open_chacha_db(&dir, "owner-portrait.db", 97);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [57_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);
    let self_local = "self_contact_v1_portraitfp";

    let mut src_v1 = build_owner_rows_source(&json!([]), &json!([]), "maya@reyes.example");
    let input = owner_input(&key, self_local);
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut src_v1, &input).unwrap();

    // User removes the seeded portrait (clearing `avatarPhotoSlotId`) and clears `email`.
    let mut clear_patch = StringMap::new();
    clear_patch.insert("avatarPhotoSlotId".to_owned(), None);
    clear_patch.insert("email".to_owned(), None);
    apply_owner_session_edit(
        &mut db,
        self_local,
        &contacts_id,
        97,
        &DocumentSessionEdit::Batch(vec![
            DocumentSessionEdit::RemoveAttachments {
                slot_ids: vec!["contact-photos:portrait".to_owned()],
            },
            DocumentSessionEdit::PatchFields { patch: clear_patch },
        ]),
    );

    // 1. Same-tag reseed must not revive portrait or cleared fields, and verify passes.
    assert_eq!(
        seed_continuity_local(&mut db, &mut blobs, &clock, &mut src_v1, &input)
            .unwrap()
            .attachments_written,
        0
    );
    assert_eq!(
        verify_seed_local(
            &mut db,
            &mut blobs,
            &mut src_v1,
            &owner_verify(&key, self_local)
        )
        .unwrap()
        .attachments_verified,
        0
    );

    // 2. Changed-tag reseed must NOT refill dangling `avatarPhotoSlotId` or cleared `email`.
    let mut src_v2 = build_owner_rows_source(&json!([]), &json!([]), "maya.v2@reyes.example");
    assert_eq!(
        seed_continuity_local(&mut db, &mut blobs, &clock, &mut src_v2, &input)
            .unwrap()
            .attachments_written,
        0
    );
    let recon = reconstruct_document_from_storage(&mut db, "documents", self_local, 1).unwrap();
    assert_eq!(list_document_attachments(&recon.doc).len(), 0);
    let fields = read_raw_structured_fields(&recon.doc);
    assert!(fields.get("avatarPhotoSlotId").is_none());
    assert!(fields.get("email").is_none());
    assert_eq!(
        verify_seed_local(
            &mut db,
            &mut blobs,
            &mut src_v2,
            &owner_verify(&key, self_local)
        )
        .unwrap()
        .attachments_verified,
        0
    );
}
