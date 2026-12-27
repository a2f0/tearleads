//! Regression tests for second-device UUID-keyed owner self-contact lookup,
//! undownloaded owner contact hydration guard, and undownloaded remote folder
//! metadata guards for icon and `primaryDocumentId` backfill.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::projectors::RawFieldValue;
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, replace_document_container_links,
    upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_core::canonical::StringMap;

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::{
    initialize_document_kind, list_document_attachments, read_document_kind,
    read_raw_structured_fields, write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_base64,
    encode_version_vector, export_full_history_snapshot,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DocumentSessionManager, OpenDocumentSessionOptions,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::deterministic::{derive_stable_document_id, seed_folder_id, seed_system_container_id};
use super::runner::{SeedContinuityLocalInput, seed_continuity_local};
use super::tests_v9::build_v9_showcase_source;
use super::verify::{VerifySeedLocalInput, verify_seed_local};

fn seed_input<'a>(
    key: &'a [u8; 32],
    self_local: Option<&'a str>,
    peer_seed: &'a str,
) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: key,
        epoch1_user_encryption_secret_key: None,
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
        owner_self_contact_local_id: self_local,
        owner_encapsulation_public_key_b64: None,
        runtime_peer_seed: Some(peer_seed),
    }
}

fn verify_input<'a>(key: &'a [u8; 32], self_local: Option<&'a str>) -> VerifySeedLocalInput<'a> {
    VerifySeedLocalInput {
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: key,
        epoch1_user_encryption_secret_key: None,
        verify_folders_reference_date: Some("2026-04-01"),
        expect_member_additions: false,
        owner_self_contact_local_id: self_local,
        owner_encapsulation_public_key_b64: None,
    }
}

fn remote_folder_record(id: &str, parent_id: &str) -> ContainerRecord {
    ContainerRecord {
        id: id.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: Some(parent_id.to_owned()),
        system_slot: None,
        metadata_document_id: Some(format!("meta-{id}")),
        effective_access_level: "admin".to_owned(),
        display_name: None,
        icon: None,
        root_lane_member: false,
        local_created_at: "2026-03-01T00:00:00.000Z".to_owned(),
        local_updated_at: "2026-03-01T00:00:00.000Z".to_owned(),
        server_created_at: Some("2026-03-01T00:00:00.000Z".to_owned()),
        server_updated_at: Some("2026-03-01T00:00:00.000Z".to_owned()),
    }
}

fn remote_doc_record(app_kind: &str, local_id: &str, doc_id: &str, vv: String) -> DocumentRecord {
    DocumentRecord {
        app_kind: app_kind.to_owned(),
        local_id: local_id.to_owned(),
        document_id: Some(doc_id.to_owned()),
        access_epoch: 1,
        access_state_hash: Some("manifest-hash-1".to_owned()),
        effective_access_level: "admin".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: Some("salt".to_owned()),
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: vv,
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: "2026-03-01T00:00:00.000Z".to_owned(),
    }
}

fn seed_downloaded_folder_meta(
    db: &mut impl tearleads_client::ports::StoragePort,
    folder_id: &str,
    name: &str,
) {
    let doc = create_document_with_peer_id(19).unwrap();
    doc.get_map("container").insert("name", name).unwrap();
    doc.commit();
    let vv = encode_version_vector(&doc);
    let snap = encode_base64(&export_full_history_snapshot(&doc).unwrap());
    upsert_document(
        db,
        &remote_doc_record(
            CONTAINER_METADATA_APP_KIND,
            folder_id,
            &format!("meta-{folder_id}"),
            vv.clone(),
        ),
    )
    .unwrap();
    let _ = save_history_checkpoint_cas(
        db,
        &DocumentHistoryCheckpoint {
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: folder_id.to_owned(),
            snapshot: snap,
            end_version_vector: vv,
            revision: "remote-meta-v1".to_owned(),
            updated_at: "2026-03-02T00:00:00.000Z".to_owned(),
        },
        None,
    )
    .unwrap();
}

#[test]
fn local_seed_merges_and_verifies_uuid_keyed_owner_self_contact() {
    let dir = TempTestDir::new("seed-v9-uuid-owner-merge");
    let mut db = open_chacha_db(&dir, "uuid-owner.db", 91);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [51_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    let self_local = "self_contact_v1_seconddevice01";
    let owner_doc_id = derive_stable_document_id(self_local);
    // Second device lists the remote self-contact under `local_id == document_id` (UUID).
    let doc = create_document_with_peer_id(21).unwrap();
    initialize_document_kind(&doc, "contact").unwrap();
    let mut initial = StringMap::new();
    initial.insert("firstName".to_owned(), Some("You".to_owned()));
    initial.insert("isSelf".to_owned(), Some("1".to_owned()));
    write_structured_fields(&doc, &initial).unwrap();
    doc.commit();
    let vv = encode_version_vector(&doc);
    let snap = encode_base64(&export_full_history_snapshot(&doc).unwrap());
    upsert_document(
        &mut db,
        &remote_doc_record("documents", &owner_doc_id, &owner_doc_id, vv.clone()),
    )
    .unwrap();
    let _ = save_history_checkpoint_cas(
        &mut db,
        &DocumentHistoryCheckpoint {
            app_kind: "documents".to_owned(),
            local_id: owner_doc_id.clone(),
            snapshot: snap,
            end_version_vector: vv,
            revision: "remote-v1".to_owned(),
            updated_at: "2026-03-01T00:00:00.000Z".to_owned(),
        },
        None,
    )
    .unwrap();
    let _ = materialize_document_projections(
        &mut db,
        &doc,
        &DocumentMaterializationInput {
            local_id: &owner_doc_id,
            document_id: Some(&owner_doc_id),
            container_id: Some(&contacts_id),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-03-01T00:00:00.000Z",
        },
    )
    .unwrap();
    replace_document_container_links(
        &mut db,
        &owner_doc_id,
        &[contacts_id.as_str()],
        "2026-03-01T00:00:00.000Z",
    )
    .unwrap();

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, Some(self_local), "device-2-uuid-owner");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    // Must NOT create a duplicate row keyed by `self_contact_v1_*`.
    assert!(
        get_document(&mut db, "documents", self_local)
            .unwrap()
            .is_none()
    );
    let recon = reconstruct_document_from_storage(&mut db, "documents", &owner_doc_id, 1).unwrap();
    let fields = read_raw_structured_fields(&recon.doc);
    assert_eq!(
        fields.get("firstName"),
        Some(&RawFieldValue::String("Maya".to_owned()))
    );
    assert_eq!(list_document_attachments(&recon.doc).len(), 2);
    let _ = verify_seed_local(
        &mut db,
        &mut blobs,
        &mut source,
        &verify_input(&key, Some(self_local)),
    )
    .unwrap();
}

#[test]
fn local_seed_skips_undownloaded_remote_owner_self_contact() {
    let dir = TempTestDir::new("seed-v9-undownloaded-owner");
    let mut db = open_chacha_db(&dir, "undownloaded-owner.db", 92);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [52_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    let self_local = "self_contact_v1_seconddevice02";
    let owner_doc_id = derive_stable_document_id(self_local);
    // Listed remote row with empty snapshot and no checkpoint/tail yet.
    upsert_document(
        &mut db,
        &remote_doc_record("documents", &owner_doc_id, &owner_doc_id, String::new()),
    )
    .unwrap();

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, Some(self_local), "device-2-undownloaded");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    assert!(
        get_document(&mut db, "documents", self_local)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        list_queued_history_updates(&mut db, "documents", &owner_doc_id)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        get_document(&mut db, "documents", &owner_doc_id)
            .unwrap()
            .unwrap()
            .snapshot_end_version,
        ""
    );
    // Immediate post-seed verification must tolerate the deliberately skipped
    // undownloaded remote self-contact instead of failing before hydration finishes.
    let _ = verify_seed_local(
        &mut db,
        &mut blobs,
        &mut source,
        &verify_input(&key, Some(self_local)),
    )
    .unwrap();
}

#[test]
fn local_seed_renames_uuid_keyed_organization_profile_in_place() {
    let dir = TempTestDir::new("seed-v9-uuid-org-profile");
    let mut db = open_chacha_db(&dir, "uuid-org-profile.db", 94);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [54_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    let org_preferred = "org-profile:org-1";
    let org_doc_id = derive_stable_document_id(org_preferred);
    let doc = create_document_with_peer_id(22).unwrap();
    initialize_document_kind(&doc, "organization_profile").unwrap();
    let mut initial = StringMap::new();
    initial.insert("name".to_owned(), Some("Personal Org".to_owned()));
    write_structured_fields(&doc, &initial).unwrap();
    doc.commit();
    let vv = encode_version_vector(&doc);
    let snap = encode_base64(&export_full_history_snapshot(&doc).unwrap());
    upsert_document(
        &mut db,
        &remote_doc_record("documents", &org_doc_id, &org_doc_id, vv.clone()),
    )
    .unwrap();
    let _ = save_history_checkpoint_cas(
        &mut db,
        &DocumentHistoryCheckpoint {
            app_kind: "documents".to_owned(),
            local_id: org_doc_id.clone(),
            snapshot: snap,
            end_version_vector: vv,
            revision: "remote-org-v1".to_owned(),
            updated_at: "2026-03-01T00:00:00.000Z".to_owned(),
        },
        None,
    )
    .unwrap();

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, None, "device-2-uuid-org");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    assert!(
        get_document(&mut db, "documents", org_preferred)
            .unwrap()
            .is_none()
    );
    let recon = reconstruct_document_from_storage(&mut db, "documents", &org_doc_id, 1).unwrap();
    assert_eq!(
        read_raw_structured_fields(&recon.doc).get("name"),
        Some(&RawFieldValue::String("Reyes-Okafor Household".to_owned()))
    );
}

#[test]
fn local_seed_merges_deferred_birth_you_contact_without_stranding_initial_edits() {
    let dir = TempTestDir::new("seed-v9-deferred-birth-you");
    let mut db = open_chacha_db(&dir, "deferred-birth-you.db", 95);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [55_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    // Create unsynced `"You"` self-contact exactly as systemBootstrapRun /
    // contactStoreInitialization does before Contacts syncs (`defer_initial_update = true`).
    let self_local = "self_contact_v1_deferredbirth";
    let mut mgr = DocumentSessionManager::new();
    let mut rng = TestRng(95);
    let mut opts =
        OpenDocumentSessionOptions::new(self_local.to_owned(), 95, "2026-04-01T00:00:00.000Z");
    opts.document_kind = "contact".to_owned();
    opts.container_id = Some(contacts_id.clone());
    opts.organization_id = Some("org-1".to_owned());
    opts.create_if_missing = true;
    opts.defer_initial_update = true;
    opts.initial_fields
        .insert("firstName".to_owned(), "You".to_owned());
    opts.initial_fields
        .insert("isSelf".to_owned(), "1".to_owned());
    let _ = mgr.open_session(&mut db, &mut rng, &opts).unwrap();
    assert_eq!(
        list_queued_history_updates(&mut db, "documents", self_local)
            .unwrap()
            .len(),
        0
    );

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, Some(self_local), "device-deferred-birth");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    // Replay ONLY the queued updates onto an empty LoroDoc (as a remote peer
    // downloading from `POST /documents` does). Without exporting from the stored
    // `pending_base_version`, the held birth (`document_kind`, `isSelf`) is stranded.
    let queued = list_queued_history_updates(&mut db, "documents", self_local).unwrap();
    assert_ne!(queued.len(), 0);
    let replayed = loro::LoroDoc::new();
    for row in &queued {
        let bytes = decode_base64(&row.update_data).unwrap();
        let _ = replayed.import(&bytes).unwrap();
    }
    assert_eq!(read_document_kind(&replayed), "contact");
    let fields = read_raw_structured_fields(&replayed);
    assert_eq!(
        fields.get("isSelf"),
        Some(&RawFieldValue::String("1".to_owned()))
    );
    assert_eq!(
        fields.get("firstName"),
        Some(&RawFieldValue::String("Maya".to_owned()))
    );
    assert_eq!(
        fields.get("lastName"),
        Some(&RawFieldValue::String("Reyes".to_owned()))
    );
}

#[test]
fn local_seed_skips_icon_and_primary_doc_when_remote_folder_metadata_undownloaded() {
    let dir = TempTestDir::new("seed-v9-undownloaded-folder-meta");
    let mut db = open_chacha_db(&dir, "undownloaded-folder-meta.db", 93);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [53_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    let mom_id = seed_folder_id(&key, &family_id, "Mom").unwrap();
    upsert_container(&mut db, &remote_folder_record(&family_id, "root-1")).unwrap();
    upsert_container(&mut db, &remote_folder_record(&mom_id, &family_id)).unwrap();
    // Mom has an empty-vv metadata placeholder row; Family has none at all.
    upsert_document(
        &mut db,
        &remote_doc_record(
            CONTAINER_METADATA_APP_KIND,
            &mom_id,
            &format!("meta-{mom_id}"),
            empty_version_vector(),
        ),
    )
    .unwrap();

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, None, "device-2-folder-meta");
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    // Neither folder may have queued metadata writes before remote metadata downloads.
    assert_eq!(
        get_container(&mut db, &family_id).unwrap().unwrap().icon,
        None
    );
    assert_eq!(get_container(&mut db, &mom_id).unwrap().unwrap().icon, None);
    assert_eq!(
        list_queued_history_updates(&mut db, CONTAINER_METADATA_APP_KIND, &family_id)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        list_queued_history_updates(&mut db, CONTAINER_METADATA_APP_KIND, &mom_id)
            .unwrap()
            .len(),
        0
    );

    // Once remote metadata finishes downloading (non-empty vv, unset icon/primaryDocumentId),
    // a subsequent reseed backfills both icon and primaryDocumentId cleanly.
    seed_downloaded_folder_meta(&mut db, &family_id, "Family");
    seed_downloaded_folder_meta(&mut db, &mom_id, "Mom");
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
        get_container(&mut db, &mom_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:user")
    );
    let mom_recon =
        reconstruct_document_from_storage(&mut db, CONTAINER_METADATA_APP_KIND, &mom_id, 1)
            .unwrap();
    let primary = match mom_recon.doc.get_map("container").get("primaryDocumentId") {
        Some(loro::ValueOrContainer::Value(loro::LoroValue::String(s))) => Some((*s).clone()),
        _ => None,
    };
    assert!(primary.as_deref().is_some_and(|s| !s.is_empty()));
}
