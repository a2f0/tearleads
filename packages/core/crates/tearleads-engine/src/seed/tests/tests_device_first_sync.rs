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
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentSyncStatus, upsert_local_intent,
};

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::{read_raw_structured_fields, read_seed_tag};
use crate::crdt::{decode_base64, import_update_slice};
use crate::editing::{
    EnsureSystemContainerAction, EnsureSystemContainerInput, ensure_system_container,
};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{
    CONTACTS_CONTAINER_ICON, CONTACTS_CONTAINER_NAME, derive_contacts_system_slot_v1,
    derive_contacts_system_slot_v2, derive_organization_trash_system_slot,
    derive_stable_document_id, seed_folder_id, seed_local_id,
};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, seed_continuity_local};
use super::spec::{MemoryAssetSource, load_continuity_assets};
use super::tests_v9::build_v9_showcase_source;
use super::tests_v9_helpers::{
    V9LocalHarness, build_v10_memory_source, seed_v9_remote_doc, v9_local_input, v9_verify_input,
};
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
    build_v10_memory_source(
        seed_json,
        &[("title.pdf", b"%PDF-1.7-VEHICLE-TITLE-BYTES".to_vec())],
    )
}

fn make_input<'a>(
    key: &'a [u8; 32],
    sync_mode: LocalSeedSyncMode,
    runtime_peer_seed: &'a str,
) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        sync_mode,
        ..v9_local_input(key, runtime_peer_seed)
    }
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
        &v9_verify_input(&key),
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
    let (mut h, key) = V9LocalHarness::root_only("seed-device-first", "device-first.db", 104, 62);
    let epoch1_key = [0x77_u8; 32];
    let expected_v2_slot = derive_contacts_system_slot_v2(&epoch1_key).unwrap();

    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    seed_offline_container(&mut h.db, &family_id, "org-1", Some("root-1"), "Family");

    let mut src = build_v9_showcase_source();
    let mut input = v9_local_input(&key, "dev-seed-1");
    input.epoch1_user_encryption_secret_key = Some(&epoch1_key);
    let report = h.seed(&mut src, &input);
    assert_eq!(report.folders_existing, 1);
    assert_eq!(report.folders_created, 1);

    let contacts = get_container(&mut h.db, &report.contacts_container_id)
        .unwrap()
        .expect("Contacts container");
    assert_eq!(
        contacts.system_slot.as_deref(),
        Some(expected_v2_slot.as_str())
    );

    let mom_id = seed_folder_id(&key, &family_id, "Mom").unwrap();
    let trash_slot = derive_organization_trash_system_slot("org-1");
    let trash_id = list_all_containers(&mut h.db)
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
        let intent = get_local_intent(&mut h.db, LocalIntentLane::ContainerCreate, cid)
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
        &mut h.db,
        &key,
        &loaded.dataset_sha256,
        &report.contacts_container_id,
        &mom_id,
    );

    let mut verify_in = v9_verify_input(&key);
    verify_in.epoch1_user_encryption_secret_key = Some(&epoch1_key);
    let verified = h.verify(&mut src, &verify_in);
    assert_eq!(verified.documents_verified, 9);
    assert_eq!(verified.folders_verified, 2);
}

#[test]
fn device_first_sync_upgrades_unqueued_v1_contacts_copy_and_preserves_queued_v1_slot() {
    for pre_queued in [false, true] {
        let tag = if pre_queued { "queued" } else { "unqueued" };
        let (mut h, key) = V9LocalHarness::root_only(
            &format!("seed-{tag}-v1"),
            &format!("{tag}-v1.db"),
            if pre_queued { 110 } else { 108 },
            if pre_queued { 67 } else { 65 },
        );
        let v1_slot = derive_contacts_system_slot_v1(&key).unwrap();
        let epoch1_key = [0x88_u8; 32];
        let v2_slot = derive_contacts_system_slot_v2(&epoch1_key).unwrap();

        let copy_id = format!("local-{tag}-v1-contacts");
        seed_offline_container(&mut h.db, &copy_id, "org-1", Some("root-1"), "Contacts");
        let _ =
            h.db.exec(&SqlQuery {
                sql: r#"UPDATE "containers" SET system_slot = ?2 WHERE id = ?1"#.to_owned(),
                bindings: vec![
                    SqlValue::Text(copy_id.clone()),
                    SqlValue::Text(v1_slot.clone()),
                ],
            })
            .unwrap();
        if pre_queued {
            let queued = crate::editing::container_move::build_create_intent(
                "existing-v1-create".to_owned(),
                &copy_id,
                "root-1",
                false,
                "2026-04-01T00:00:00.000Z",
            );
            upsert_local_intent(&mut h.db, &queued).unwrap();
        }

        let mut src = minimal_file_with_attachment_source();
        let peer_seed = format!("dev-{tag}-v1");
        let mut input = v9_local_input(&key, &peer_seed);
        input.epoch1_user_encryption_secret_key = Some(&epoch1_key);
        let report = h.seed(&mut src, &input);
        assert_eq!(report.contacts_container_id, copy_id);

        let contacts = get_container(&mut h.db, &copy_id)
            .unwrap()
            .expect("Contacts container");
        let expected_slot = if pre_queued { &v1_slot } else { &v2_slot };
        assert_eq!(
            contacts.system_slot.as_deref(),
            Some(expected_slot.as_str())
        );
        let intent = get_local_intent(&mut h.db, LocalIntentLane::ContainerCreate, &copy_id)
            .unwrap()
            .expect("Contacts must have a pending container.create intent");
        assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);
    }
}

#[test]
fn signed_out_device_first_seed_defers_v1_contacts_create_until_v2_promotion() {
    let (mut h, key) = V9LocalHarness::root_only("seed-defer-v1", "defer-v1.db", 109, 66);
    let v1_slot = derive_contacts_system_slot_v1(&key).unwrap();
    let epoch1_key = [0x99_u8; 32];
    let v2_slot = derive_contacts_system_slot_v2(&epoch1_key).unwrap();

    let mut src = minimal_file_with_attachment_source();
    let report = h.seed(&mut src, &v9_local_input(&key, "dev-signed-out"));

    let contacts = get_container(&mut h.db, &report.contacts_container_id)
        .unwrap()
        .expect("v1 Contacts container");
    assert_eq!(contacts.system_slot.as_deref(), Some(v1_slot.as_str()));
    assert!(
        get_local_intent(
            &mut h.db,
            LocalIntentLane::ContainerCreate,
            &report.contacts_container_id,
        )
        .unwrap()
        .is_none(),
        "signed-out v1 Contacts must stay local-only until promoted to v2"
    );
    let garage_id = seed_folder_id(&key, "root-1", "Garage").unwrap();
    assert!(
        get_local_intent(&mut h.db, LocalIntentLane::ContainerCreate, &garage_id)
            .unwrap()
            .is_some(),
        "ordinary folders still queue container.create intents"
    );

    // Once enrolled with epoch-1 user encryption key, ensure_system_container
    // upgrades that exact local v1 copy to v2 in place and queues its upload.
    let mut rng = TestRng(77);
    let promoted = ensure_system_container(
        &mut h.db,
        &mut rng,
        &EnsureSystemContainerInput {
            parent_id: "root-1",
            organization_id: "org-1",
            system_slot: &v2_slot,
            local_copy_id: Some(&report.contacts_container_id),
            name: CONTACTS_CONTAINER_NAME,
            icon: Some(CONTACTS_CONTAINER_ICON),
            defer_remote_sync: false,
            promote_local_only: true,
            await_parent_listing: false,
            runtime_seed: "dev-signed-out",
            user_id: Some("user-maya"),
            now_iso: "2026-04-01T00:05:00.000Z",
        },
        None,
    )
    .unwrap();
    assert_eq!(promoted.container.id, report.contacts_container_id);
    assert_eq!(promoted.action, EnsureSystemContainerAction::Promoted);
    assert!(promoted.intent_enqueued);
    let upgraded = get_container(&mut h.db, &report.contacts_container_id)
        .unwrap()
        .expect("promoted Contacts container");
    assert_eq!(upgraded.system_slot.as_deref(), Some(v2_slot.as_str()));
    let intent = get_local_intent(
        &mut h.db,
        LocalIntentLane::ContainerCreate,
        &report.contacts_container_id,
    )
    .unwrap()
    .expect("promoted v2 Contacts must now queue a container.create intent");
    assert_eq!(intent.sync_status, LocalIntentSyncStatus::Pending);
}

#[test]
fn second_device_uuid_keyed_docs_are_skipped_without_duplicates() {
    let (mut h, key) = V9LocalHarness::new("seed-second-device-skip", "second-dev.db", 105, 63);

    let mut src = minimal_file_with_attachment_source();
    let loaded = load_continuity_assets(&mut src).unwrap();
    let rosa_seed_local =
        seed_local_id(&key, "root-1", &loaded.dataset_sha256, "contact/0").unwrap();
    let rosa_server_id = derive_stable_document_id(&rosa_seed_local);
    let contacts_id = h.contacts_id.clone();
    seed_v9_remote_doc(
        &mut h.db,
        "contact",
        &rosa_server_id,
        &rosa_server_id,
        Some(&contacts_id),
        77,
        &[("firstName", "Rosa"), ("lastName", "Diaz")],
    );

    let report = h.seed(&mut src, &v9_local_input(&key, "dev-seed-2"));
    assert_eq!(report.documents_skipped_existing, 1);
    assert_eq!(report.documents_created, 2);
    assert!(
        get_document(&mut h.db, "documents", &rosa_seed_local)
            .unwrap()
            .is_none(),
        "second-device UUID-keyed doc must not be duplicated under deterministic seed local_id"
    );
    let garage_id = seed_folder_id(&key, "root-1", "Garage").unwrap();
    assert!(get_container(&mut h.db, &garage_id).unwrap().is_some());
    let rosa_links = list_document_container_links(&mut h.db, &rosa_server_id).unwrap();
    assert!(rosa_links.contains(&garage_id));
}

fn additions_source() -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [
            {
                "id": "rosa",
                "fields": { "firstName": "Rosa", "lastName": "Diaz" },
                "rows": [{ "recordType": "email", "label": "Home", "value": "rosa@example.test" }]
            }
        ],
        "groups": [{ "name": "Editors", "members": ["rosa"] }],
        "folders": [
            {
                "name": "Shared",
                "grants": [{ "group": "Editors", "access": "write" }],
                "notes": [{
                    "text": "Plan\n- Pack bag",
                    "additions": [{ "author": "rosa", "text": "\n- Bring charger" }]
                }],
                "files": [{
                    "kind": "todo_list",
                    "fields": { "listName": "Errands" },
                    "attachments": [],
                    "rows": [{ "text": "Buy milk", "priority": "high", "dueOffsetDays": "2", "order": "1" }],
                    "additions": [{
                        "author": "rosa",
                        "rows": [{ "text": "Pick up mail", "priority": "low", "dueOffsetDays": "4", "order": "2" }]
                    }]
                }]
            }
        ]
    })
    .to_string();
    build_v10_memory_source(seed_json, &[])
}

#[test]
fn two_devices_with_different_clocks_and_peer_seeds_merge_without_reused_op_id() {
    let (mut dev_a, key) = V9LocalHarness::new("seed-two-dev-a", "dev-a.db", 106, 64);
    let (mut dev_b, _) = V9LocalHarness::new("seed-two-dev-b", "dev-b.db", 107, 64);
    dev_a.clock = FixedClock(1_775_001_600_000); // 2026-04-01
    dev_b.clock = FixedClock(1_775_088_000_000); // 2026-04-02

    let mut src_a = additions_source();
    let mut src_b = additions_source();
    let mut in_a = v9_local_input(&key, "device-alpha");
    in_a.apply_member_additions = true;
    in_a.reference_date = Some("2026-04-01");
    let mut in_b = v9_local_input(&key, "device-beta");
    in_b.apply_member_additions = true;
    in_b.reference_date = Some("2026-04-02");

    let rep_a = dev_a.seed(&mut src_a, &in_a);
    let rep_b = dev_b.seed(&mut src_b, &in_b);
    assert_eq!(rep_a.note_additions_applied, 1);
    assert_eq!(rep_a.file_additions_applied, 1);
    assert_eq!(rep_b.note_additions_applied, 1);
    assert_eq!(rep_b.file_additions_applied, 1);

    for (doc_key, expected_updates) in [
        ("contact/0", 1_usize),
        ("folder/0/note/0", 2_usize),
        ("folder/0/file/0", 2_usize),
    ] {
        let local_id = seed_local_id(&key, "root-1", &rep_a.dataset_sha256, doc_key).unwrap();
        let q_a = list_queued_history_updates(&mut dev_a.db, "documents", &local_id).unwrap();
        let q_b = list_queued_history_updates(&mut dev_b.db, "documents", &local_id).unwrap();
        assert_eq!(q_a.len(), expected_updates, "dev_a {doc_key}");
        assert_eq!(q_b.len(), expected_updates, "dev_b {doc_key}");
        assert!(q_a[0].id.starts_with("seed-init:"));
        assert!(q_b[0].id.starts_with("seed-init:"));
        if expected_updates == 2 {
            assert!(q_a[1].id.starts_with("seed-add:"));
            assert!(q_b[1].id.starts_with("seed-add:"));
        }
        for row_a in &q_a {
            assert!(
                q_b.iter().all(|row_b| row_b.id != row_a.id),
                "update_id collision for {doc_key}"
            );
        }

        let recon_a = reconstruct_document_from_storage(&mut dev_a.db, "documents", &local_id, 1)
            .unwrap()
            .doc;
        let recon_b = reconstruct_document_from_storage(&mut dev_b.db, "documents", &local_id, 2)
            .unwrap()
            .doc;
        // Founding `seedTag` stays identical across different clocks/reference dates
        // so `DocumentSyncStepMachine` can dedupe unedited 409-adopted seeds.
        let tag_a = read_seed_tag(&recon_a).expect("seedTag on dev_a");
        assert_eq!(read_seed_tag(&recon_b).as_deref(), Some(tag_a.as_str()));

        let peers_a: Vec<u64> = recon_a.oplog_vv().keys().copied().collect();
        let peers_b: Vec<u64> = recon_b.oplog_vv().keys().copied().collect();
        assert!(
            peers_a.iter().all(|p| !peers_b.contains(p)),
            "peer_id collision on {doc_key}: a={peers_a:?} b={peers_b:?}"
        );

        // Cross-importing each device's queued updates into the other device's LoroDoc
        // must succeed with zero `ReusedOperationId` errors; structured fields converge.
        for row in &q_a {
            import_update_slice(&recon_b, &decode_base64(&row.update_data).unwrap())
                .unwrap_or_else(|e| panic!("import A->B failed for {doc_key}: {e}"));
        }
        for row in &q_b {
            import_update_slice(&recon_a, &decode_base64(&row.update_data).unwrap())
                .unwrap_or_else(|e| panic!("import B->A failed for {doc_key}: {e}"));
        }
        assert_eq!(
            read_raw_structured_fields(&recon_a),
            read_raw_structured_fields(&recon_b),
            "structured fields must converge for {doc_key}"
        );
    }
}
