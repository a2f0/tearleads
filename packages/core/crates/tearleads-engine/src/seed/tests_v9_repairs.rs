//! Local regression tests for schema v9 review repairs:
//! - Pre-existing app-bootstrapped `"You"` self-contact merge & delta queueing
//! - Local `org-profile` rename queueing a `QueuedLocal` delta & preserving tail renames

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::StoragePort;
use tearleads_client::projectors::RawFieldValue;
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
    append_history_updates, list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_core::canonical::StringMap;

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::{
    initialize_document_kind, list_document_attachments, read_raw_structured_fields,
    write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector,
    export_full_history_snapshot, export_updates_since,
};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db, seed_container};

use super::deterministic::{
    derive_stable_document_id, seed_digest_bytes, seed_digest_str, seed_system_container_id,
};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, seed_continuity_local};
use super::spec::MemoryAssetSource;
use super::verify::{VerifySeedLocalInput, verify_seed_local};

pub(super) fn minimal_owner_and_todo_source() -> MemoryAssetSource {
    minimal_owner_and_todo_source_with_email("maya@reyes.example")
}

pub(super) fn minimal_owner_and_todo_source_with_email(email: &str) -> MemoryAssetSource {
    let seed_json = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "organizationName": "Reyes-Okafor Household",
        "owner": {
            "id": "maya-reyes",
            "avatar": { "file": "maya.png", "mimeType": "image/png" },
            "photos": [{ "file": "maya-extra.jpg", "mimeType": "image/jpeg" }],
            "fields": {
                "firstName": "Maya",
                "lastName": "Reyes",
                "email": email
            }
        },
        "contacts": [
            { "id": "carlos-reyes", "fields": { "firstName": "Carlos", "lastName": "Reyes" } }
        ],
        "files": [
            {
                "id": "house-tasks",
                "kind": "todo_list",
                "fields": { "title": "House Tasks" },
                "attachments": [],
                "rows": [
                    {
                        "id": "t1",
                        "title": "Check porch lights",
                        "done": "0",
                        "assigneeContact": "carlos-reyes",
                        "dueOffsetDays": "2"
                    }
                ]
            }
        ],
        "groups": [{ "name": "Family", "members": ["carlos-reyes"] }],
        "folders": []
    })
    .to_string();
    let maya = vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4];
    let extra = vec![0xFF, 0xD8, 0xFF, 0xE0, 5, 6, 7, 8];
    let expectations = r#"{"schemaVersion":10}"#.to_owned();
    let manifest = json!({
        "files": [
            { "path": "tearleads/seed.json", "bytes": seed_json.len(), "sha256": seed_digest_str(&seed_json) },
            { "path": "tearleads/expectations.json", "bytes": expectations.len(), "sha256": seed_digest_str(&expectations) },
            { "path": "tearleads/maya.png", "bytes": maya.len(), "sha256": seed_digest_bytes(&maya) },
            { "path": "tearleads/maya-extra.jpg", "bytes": extra.len(), "sha256": seed_digest_bytes(&extra) }
        ]
    })
    .to_string();
    let mut src = MemoryAssetSource::new();
    src.insert("manifest.json", manifest.into_bytes());
    src.insert("tearleads/seed.json", seed_json.into_bytes());
    src.insert("tearleads/expectations.json", expectations.into_bytes());
    src.insert("tearleads/maya.png", maya);
    src.insert("tearleads/maya-extra.jpg", extra);
    src
}

fn seed_bootstrapped_you_contact(
    db: &mut impl StoragePort,
    local_id: &str,
    user_id: &str,
    enc_pub_b64: &str,
    synced: bool,
    contacts_id: Option<&str>,
) {
    let doc = create_document_with_peer_id(99).unwrap();
    initialize_document_kind(&doc, "contact").unwrap();
    let fields = StringMap::from_pairs([
        ("firstName".to_owned(), Some("You".to_owned())),
        ("isSelf".to_owned(), Some("1".to_owned())),
        ("userId".to_owned(), Some(user_id.to_owned())),
        (
            "encapsulationPublicKey".to_owned(),
            Some(enc_pub_b64.to_owned()),
        ),
    ]);
    write_structured_fields(&doc, &fields).unwrap();
    let snap = export_full_history_snapshot(&doc).unwrap();
    let vv = encode_version_vector(&doc);
    let doc_id = synced.then(|| derive_stable_document_id(local_id));
    upsert_document(
        db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            document_id: doc_id.clone(),
            access_epoch: 1,
            access_state_hash: synced.then(|| "hash-1".to_owned()),
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: synced.then(|| "1".to_owned()),
            pending_base_version: Some(vv.clone()),
            pull_continuation: None,
            peer_salt: synced.then(|| "boot-salt".to_owned()),
            committed_version: synced.then(|| vv.clone()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: vv.clone(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    assert!(
        save_history_checkpoint_cas(
            db,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: local_id.to_owned(),
                snapshot: encode_base64(&snap),
                end_version_vector: vv,
                revision: "boot-rev-1".to_owned(),
                updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
            },
            None,
        )
        .unwrap()
    );
    if let Some(cid) = contacts_id {
        let _ = crate::materializer::materialize_document_projections(
            db,
            &doc,
            &crate::materializer::DocumentMaterializationInput {
                local_id,
                document_id: doc_id.as_deref(),
                container_id: Some(cid),
                organization_id: Some("org-1"),
                icon: None,
                updated_at: "2026-04-01T00:00:00.000Z",
            },
        )
        .unwrap();
    }
}

#[test]
fn local_seed_merges_preexisting_app_bootstrapped_self_contact_and_queues_delta() {
    let dir = TempTestDir::new("seed-v9-self-merge");
    let mut db = open_chacha_db(&dir, "self-merge.db", 81);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let mut source = minimal_owner_and_todo_source();
    let key = [31_u8; 32];
    let enc_key = [32_u8; 32];
    let self_local_id = "self_contact_v1_cafebabe";
    let enc_pub_b64 = "QUFB";
    seed_container(&mut db, "root-1", "org-1", None, true);
    seed_bootstrapped_you_contact(&mut db, self_local_id, "user-maya", enc_pub_b64, true, None);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    replace_document_container_links(
        &mut db,
        &derive_stable_document_id(self_local_id),
        &[contacts_id.as_str()],
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap();

    let input = SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: Some(&enc_key),
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
        owner_self_contact_local_id: Some(self_local_id),
        owner_encapsulation_public_key_b64: Some(enc_pub_b64),
        runtime_peer_seed: Some("device-seed-self"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let r1 = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    assert_eq!(r1.documents_skipped_existing, 1);
    assert_eq!(r1.attachments_written, 2);

    let recon = reconstruct_document_from_storage(&mut db, "documents", self_local_id, 1).unwrap();
    let fields = read_raw_structured_fields(&recon.doc);
    assert_eq!(
        fields.get("firstName"),
        Some(&RawFieldValue::String("Maya".to_owned()))
    );
    assert_eq!(
        fields.get("lastName"),
        Some(&RawFieldValue::String("Reyes".to_owned()))
    );
    assert_eq!(list_document_attachments(&recon.doc).len(), 2);
    let queued = list_queued_history_updates(&mut db, "documents", self_local_id).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(
        list_pending_attachments(&mut db, self_local_id)
            .unwrap()
            .len(),
        2
    );

    // Rerun is idempotent and queues no extra update.
    let r2 = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    assert_eq!(r2.attachments_written, 0);
    assert_eq!(
        list_queued_history_updates(&mut db, "documents", self_local_id)
            .unwrap()
            .len(),
        1
    );

    // Local verification passes on the merged app-bootstrapped self-contact.
    let verified = verify_seed_local(
        &mut db,
        &mut blobs,
        &mut source,
        &VerifySeedLocalInput {
            root_id: "root-1",
            writer_user_id: "user-maya",
            signing_private_key: &key,
            epoch1_user_encryption_secret_key: Some(&enc_key),
            verify_folders_reference_date: Some("2026-04-01"),
            expect_member_additions: false,
            owner_self_contact_local_id: Some(self_local_id),
            owner_encapsulation_public_key_b64: Some(enc_pub_b64),
        },
    )
    .unwrap();
    assert_eq!(verified.documents_verified, 3);
    assert_eq!(verified.attachments_verified, 2);
}

fn seed_existing_personal_org_profile(db: &mut impl StoragePort) -> (loro::LoroDoc, String) {
    let org_local = "org-profile:org-1";
    let doc = create_document_with_peer_id(77).unwrap();
    initialize_document_kind(&doc, "organization_profile").unwrap();
    let mut f = StringMap::new();
    f.insert("name".to_owned(), Some("Personal Org".to_owned()));
    write_structured_fields(&doc, &f).unwrap();
    let snap = export_full_history_snapshot(&doc).unwrap();
    let vv = encode_version_vector(&doc);
    upsert_document(
        db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: org_local.to_owned(),
            document_id: Some(derive_stable_document_id(org_local)),
            access_epoch: 1,
            access_state_hash: Some("org-hash-1".to_owned()),
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: Some("1".to_owned()),
            pending_base_version: Some(vv.clone()),
            pull_continuation: None,
            peer_salt: Some("org-salt".to_owned()),
            committed_version: Some(vv.clone()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: vv.clone(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    assert!(
        save_history_checkpoint_cas(
            db,
            &DocumentHistoryCheckpoint {
                app_kind: "documents".to_owned(),
                local_id: org_local.to_owned(),
                snapshot: encode_base64(&snap),
                end_version_vector: vv.clone(),
                revision: "org-rev-1".to_owned(),
                updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
            },
            None,
        )
        .unwrap()
    );
    (doc, vv)
}

#[test]
fn local_org_profile_rename_queues_delta_and_respects_tail_rename() {
    let dir = TempTestDir::new("seed-v9-org-rename");
    let mut db = open_chacha_db(&dir, "org-rename.db", 82);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let mut source = minimal_owner_and_todo_source();
    let key = [33_u8; 32];
    let org_local = "org-profile:org-1";
    seed_container(&mut db, "root-1", "org-1", None, true);
    let (doc, vv) = seed_existing_personal_org_profile(&mut db);

    // Append a tail update renaming it to "Custom Household" before seeding.
    let mut tail_patch = StringMap::new();
    tail_patch.insert("name".to_owned(), Some("Custom Household".to_owned()));
    write_structured_fields(&doc, &tail_patch).unwrap();
    let tail_delta = export_updates_since(&doc, Some(&vv)).unwrap();
    append_history_updates(
        &mut db,
        &[DocumentHistoryUpdate {
            id: "tail:1".to_owned(),
            app_kind: "documents".to_owned(),
            local_id: org_local.to_owned(),
            update_data: encode_base64(&tail_delta),
            created_at: "2026-04-01T00:01:00.000Z".to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )
    .unwrap();

    let input = SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: None,
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
        owner_self_contact_local_id: None,
        owner_encapsulation_public_key_b64: None,
        runtime_peer_seed: Some("device-seed-org"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    let after_tail = reconstruct_document_from_storage(&mut db, "documents", org_local, 1).unwrap();
    assert_eq!(
        read_raw_structured_fields(&after_tail.doc).get("name"),
        Some(&RawFieldValue::String("Custom Household".to_owned())),
        "tail rename must not be clobbered"
    );
    assert_eq!(
        list_queued_history_updates(&mut db, "documents", org_local)
            .unwrap()
            .len(),
        0
    );

    // Without a tail rename, seeding renames "Personal Org" AND queues a QueuedLocal delta.
    let dir2 = TempTestDir::new("seed-v9-org-rename-2");
    let mut db2 = open_chacha_db(&dir2, "org-rename-2.db", 83);
    seed_container(&mut db2, "root-1", "org-1", None, true);
    let _ = seed_existing_personal_org_profile(&mut db2);
    let _ = seed_continuity_local(&mut db2, &mut blobs, &clock, &mut source, &input).unwrap();
    let renamed = reconstruct_document_from_storage(&mut db2, "documents", org_local, 1).unwrap();
    assert_eq!(
        read_raw_structured_fields(&renamed.doc).get("name"),
        Some(&RawFieldValue::String("Reyes-Okafor Household".to_owned()))
    );
    assert_eq!(
        list_queued_history_updates(&mut db2, "documents", org_local)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn local_seed_merges_unsynced_you_contact_queues_uploads_and_verifies() {
    use tearleads_client::repos::attachments::list_attachment_blob_projections;
    use tearleads_client::repos::documents::get_document;

    let dir = TempTestDir::new("seed-v9-unsynced-you");
    let mut db = open_chacha_db(&dir, "unsynced-you.db", 88);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [48_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    // Pre-seed an unsynced device-first `"You"` contact (`document_id: None`).
    let self_local = "self_contact_v1_unsyncedfp";
    seed_bootstrapped_you_contact(
        &mut db,
        self_local,
        "user-maya",
        "enc-1",
        false,
        Some(&contacts_id),
    );

    let mut source = minimal_owner_and_todo_source();
    let input = SeedContinuityLocalInput {
        organization_id: "org-1",
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: None,
        reference_date: Some("2026-04-01"),
        apply_member_additions: false,
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        runtime_peer_seed: Some("device-seed-unsynced"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let report = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    assert_eq!(report.attachments_written, 2);
    assert_eq!(
        get_document(&mut db, "documents", self_local)
            .unwrap()
            .unwrap()
            .document_id,
        None
    );
    let projs = list_attachment_blob_projections(&mut db, self_local).unwrap();
    assert_eq!(projs.len(), 2);
    assert!(projs.iter().all(|p| p.blob_id.is_none()));
    assert_eq!(
        list_pending_attachments(&mut db, self_local).unwrap().len(),
        2
    );

    let verified = verify_seed_local(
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
            owner_self_contact_local_id: Some(self_local),
            owner_encapsulation_public_key_b64: Some("enc-1"),
        },
    )
    .unwrap();
    assert_eq!(verified.attachments_verified, 2);
}
