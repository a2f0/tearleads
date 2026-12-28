//! Unit tests for `LocalSeedSyncMode` (`DeviceFirstSync` vs `OfflineOnly`
//! guard), device-first Continuity queueing (container creates, unsynced docs,
//! queued initial CRDT updates, pending attachments, multi-folder placement
//! intents), second-device UUID-keyed skipping, and pre-sync local verification.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::containers::{get_container, list_all_containers};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, list_intent_link_targets};
use tearleads_client::repos::documents::{get_document, list_document_container_links};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};

use crate::blobs::MemoryBlobStore;
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{
    derive_organization_trash_system_slot, derive_stable_document_id, seed_digest_bytes,
    seed_digest_str, seed_folder_id, seed_local_id,
};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, seed_continuity_local};
use super::spec::{MemoryAssetSource, load_continuity_assets};
use super::tests_v9::build_v9_showcase_source;
use super::tests_v9_hydration_guards::{seed_input, seed_remote_doc, verify_input};
use super::verify::verify_seed_local;

fn seed_offline_container(
    db: &mut impl StoragePort,
    id: &str,
    org_id: &str,
    parent_id: Option<&str>,
    name: &str,
) {
    seed_container(db, id, org_id, parent_id, parent_id.is_none());
    let _ = db
        .exec(&SqlQuery {
            sql: r#"UPDATE "containers"
                    SET server_created_at = NULL, server_updated_at = NULL,
                        metadata_document_id = NULL, display_name = ?2
                    WHERE id = ?1"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(id.to_owned()),
                SqlValue::Text(name.to_owned()),
            ],
        })
        .unwrap();
}

fn minimal_file_with_attachment_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            { "id": "rosa", "fields": { "firstName": "Rosa", "lastName": "Diaz" } }
        ],
        "files": [
            {
                "id": "car-title",
                "kind": "vehicle",
                "fields": { "make": "Honda", "model": "CR-V", "year": "2024" },
                "attachments": [
                    { "file": "title.pdf", "mimeType": "application/pdf", "slot": "title" }
                ]
            }
        ],
        "folders": [
            {
                "name": "Garage",
                "linkedDocuments": ["rosa"],
                "primaryDocument": "rosa",
                "notes": [{ "text": "Service log\n- Oil change" }],
                "files": []
            }
        ]
    })
    .to_string();
    let pdf = b"%PDF-1.7-VEHICLE-TITLE-BYTES".to_vec();
    let expectations = r#"{"schemaVersion":10}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_str(&seed_json) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": seed_digest_str(&expectations) },
            { "path": "tearleads/title.pdf", "bytes": pdf.len(), "sha256": seed_digest_bytes(&pdf) }
        ]
    })
    .to_string();
    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    src.insert("tearleads/title.pdf", pdf);
    src
}

fn make_input<'a>(
    key: &'a [u8; 32],
    sync_mode: LocalSeedSyncMode,
    runtime_peer_seed: &'a str,
) -> SeedContinuityLocalInput<'a> {
    let mut input = seed_input(key, None, runtime_peer_seed);
    input.sync_mode = sync_mode;
    input
}

#[test]
fn offline_only_mode_is_rejected_on_synced_workspace_and_allowed_on_offline_workspace() {
    let dir = TempTestDir::new("seed-offline-guard");
    let clock = FixedClock(1_775_001_600_000);
    let key = [61_u8; 32];

    // 1. Synced root container (`server_created_at: Some(...)`) rejects `OfflineOnly`.
    let mut synced_root_db = open_chacha_db(&dir, "synced-root.db", 101);
    let mut blobs = MemoryBlobStore::new();
    let mut src = minimal_file_with_attachment_source();
    seed_container(&mut synced_root_db, "root-1", "org-1", None, true);
    let err = seed_continuity_local(
        &mut synced_root_db,
        &mut blobs,
        &clock,
        &mut src,
        &make_input(&key, LocalSeedSyncMode::OfflineOnly, "seed-guard-1"),
    )
    .expect_err("OfflineOnly must fail on synced root");
    assert!(
        matches!(err, SeedError::InvalidSpec(ref msg) if msg.contains("offline-only")),
        "expected offline-only InvalidSpec error, got {err:?}"
    );
    assert_eq!(list_all_containers(&mut synced_root_db).unwrap().len(), 1);

    // 2. Unsynced root with a synced child container in the same org ALSO rejects `OfflineOnly`.
    let mut synced_child_db = open_chacha_db(&dir, "synced-child.db", 102);
    seed_offline_container(
        &mut synced_child_db,
        "root-1",
        "org-1",
        None,
        "Offline Root",
    );
    seed_container(
        &mut synced_child_db,
        "child-synced",
        "org-1",
        Some("root-1"),
        false,
    );
    let child_err = seed_continuity_local(
        &mut synced_child_db,
        &mut blobs,
        &clock,
        &mut src,
        &make_input(&key, LocalSeedSyncMode::OfflineOnly, "seed-guard-2"),
    )
    .expect_err("OfflineOnly must fail when any container in org is synced");
    assert!(matches!(child_err, SeedError::InvalidSpec(_)));

    // 3. Purely offline workspace (`server_created_at: None` everywhere) succeeds in `OfflineOnly`.
    let mut offline_db = open_chacha_db(&dir, "offline-only.db", 103);
    seed_offline_container(&mut offline_db, "root-1", "org-1", None, "Offline Root");
    let report = seed_continuity_local(
        &mut offline_db,
        &mut blobs,
        &clock,
        &mut src,
        &make_input(&key, LocalSeedSyncMode::OfflineOnly, "seed-offline"),
    )
    .unwrap();
    assert_eq!(report.documents_created, 3);
    assert_eq!(report.folders_created, 1);
    let garage_id = seed_folder_id(&key, "root-1", "Garage").unwrap();
    assert!(
        get_local_intent(
            &mut offline_db,
            LocalIntentLane::ContainerCreate,
            &garage_id
        )
        .unwrap()
        .is_none(),
        "OfflineOnly must not enqueue container.create intents"
    );
    let loaded = load_continuity_assets(&mut src).unwrap();
    let file_local = seed_local_id(&key, "root-1", &loaded.dataset_sha256, "file/0").unwrap();
    let file_doc = get_document(&mut offline_db, "documents", &file_local)
        .unwrap()
        .unwrap();
    assert_eq!(
        file_doc.document_id.as_deref(),
        Some(derive_stable_document_id(&file_local).as_str())
    );
    let verified = verify_seed_local(
        &mut offline_db,
        &mut blobs,
        &mut src,
        &verify_input(&key, None),
    )
    .unwrap();
    assert_eq!(verified.documents_verified, 3);
}

fn assert_device_first_doc_and_placement_state(
    db: &mut impl StoragePort,
    key: &[u8; 32],
    dataset_sha256: &str,
    contacts_container_id: &str,
    mom_id: &str,
) {
    let rosa_local = seed_local_id(key, "root-1", dataset_sha256, "contact/0").unwrap();
    let rosa_row = get_document(db, "documents", &rosa_local).unwrap().unwrap();
    assert_eq!(rosa_row.document_id, None);
    assert_eq!(
        list_queued_history_updates(db, "documents", &rosa_local)
            .unwrap()
            .len(),
        1
    );

    let owner_local = seed_local_id(
        key,
        "root-1",
        dataset_sha256,
        super::documents::OWNER_SEED_DOCUMENT_KEY,
    )
    .unwrap();
    let owner_projs = list_attachment_blob_projections(db, &owner_local).unwrap();
    assert_eq!(owner_projs.len(), 2);
    assert!(owner_projs.iter().all(|p| p.blob_id.is_none()));
    assert_eq!(list_pending_attachments(db, &owner_local).unwrap().len(), 2);

    let rosa_expected_doc_id = derive_stable_document_id(&rosa_local);
    let local_links = list_document_container_links(db, &rosa_local).unwrap();
    assert!(local_links.iter().any(|c| c == contacts_container_id));
    assert!(local_links.iter().any(|c| c == mom_id));
    let placement = get_local_intent(
        db,
        LocalIntentLane::DocumentPlacement,
        &rosa_expected_doc_id,
    )
    .unwrap()
    .expect("missing document.placement intent for linked doc");
    assert_eq!(placement.local_id.as_deref(), Some(rosa_local.as_str()));
    assert_eq!(placement.sync_status, LocalIntentSyncStatus::Blocked);
    let targets = list_intent_link_targets(db, std::slice::from_ref(&placement.id))
        .unwrap()
        .remove(&placement.id)
        .unwrap_or_default();
    assert!(
        targets
            .iter()
            .any(|t| t.container_id == mom_id && t.operation == IntentLinkOperation::Link)
    );
}

#[test]
fn device_first_sync_queues_container_creates_unsynced_docs_pending_attachments_and_placements() {
    let dir = TempTestDir::new("seed-device-first");
    let mut db = open_chacha_db(&dir, "device-first.db", 104);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [62_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);

    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    seed_offline_container(&mut db, &family_id, "org-1", Some("root-1"), "Family");

    let mut src = build_v9_showcase_source();
    let report = seed_continuity_local(
        &mut db,
        &mut blobs,
        &clock,
        &mut src,
        &make_input(&key, LocalSeedSyncMode::DeviceFirstSync, "dev-seed-1"),
    )
    .unwrap();
    assert_eq!(report.folders_existing, 1);
    assert_eq!(report.folders_created, 1);

    let mom_id = seed_folder_id(&key, &family_id, "Mom").unwrap();
    let trash_slot = derive_organization_trash_system_slot("org-1");
    let trash_id = list_all_containers(&mut db)
        .unwrap()
        .into_iter()
        .find(|c| c.system_slot.as_deref() == Some(trash_slot.as_str()))
        .expect("Trash container")
        .id;
    for cid in [
        family_id.as_str(),
        mom_id.as_str(),
        report.contacts_container_id.as_str(),
        trash_id.as_str(),
    ] {
        let intent = get_local_intent(&mut db, LocalIntentLane::ContainerCreate, cid)
            .unwrap()
            .unwrap_or_else(|| panic!("missing container.create intent for {cid}"));
        assert_eq!(
            intent.sync_status,
            LocalIntentSyncStatus::Pending,
            "container {cid}"
        );
    }

    let loaded = load_continuity_assets(&mut src).unwrap();
    assert_device_first_doc_and_placement_state(
        &mut db,
        &key,
        &loaded.dataset_sha256,
        &report.contacts_container_id,
        &mom_id,
    );

    let verified =
        verify_seed_local(&mut db, &mut blobs, &mut src, &verify_input(&key, None)).unwrap();
    assert_eq!(verified.documents_verified, 9);
    assert_eq!(verified.folders_verified, 2);
}

#[test]
fn second_device_uuid_keyed_docs_are_skipped_without_duplicates() {
    let dir = TempTestDir::new("seed-second-device-skip");
    let mut db = open_chacha_db(&dir, "second-dev.db", 105);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [63_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);

    let mut src = minimal_file_with_attachment_source();
    let loaded = load_continuity_assets(&mut src).unwrap();
    let rosa_seed_local =
        seed_local_id(&key, "root-1", &loaded.dataset_sha256, "contact/0").unwrap();
    let rosa_server_id = derive_stable_document_id(&rosa_seed_local);
    let contacts_id =
        super::deterministic::seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);
    seed_remote_doc(
        &mut db,
        "contact",
        &rosa_server_id,
        &rosa_server_id,
        Some(&contacts_id),
        77,
        &[("firstName", "Rosa"), ("lastName", "Diaz")],
    );

    let report = seed_continuity_local(
        &mut db,
        &mut blobs,
        &clock,
        &mut src,
        &make_input(&key, LocalSeedSyncMode::DeviceFirstSync, "dev-seed-2"),
    )
    .unwrap();
    assert_eq!(report.documents_skipped_existing, 1);
    assert_eq!(report.documents_created, 2);
    assert!(
        get_document(&mut db, "documents", &rosa_seed_local)
            .unwrap()
            .is_none(),
        "second-device UUID-keyed doc must not be duplicated under deterministic seed local_id"
    );
    let garage_id = seed_folder_id(&key, "root-1", "Garage").unwrap();
    assert!(get_container(&mut db, &garage_id).unwrap().is_some());
    let rosa_links = list_document_container_links(&mut db, &rosa_server_id).unwrap();
    assert!(rosa_links.contains(&garage_id));
}
