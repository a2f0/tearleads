//! Regression tests for Round 2 review findings:
//! - Customised self-contact preservation (non-empty user fields, extra fields, extra attachments)
//! - v8-to-v9 local folder icon backfill on existing containers
//! - `linkedDocuments` queueing durable `document.placement` intents for already-synced server docs

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::projectors::RawFieldValue;
use tearleads_client::repos::containers::{ContainerRecord, get_container, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{DocumentHistoryCheckpoint, save_history_checkpoint_cas};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::StringMap;

use crate::blobs::MemoryBlobStore;
use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind,
    list_document_attachments, read_raw_structured_fields, write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector,
    export_full_history_snapshot,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db, seed_container};

use super::deterministic::{derive_stable_document_id, seed_folder_id, seed_system_container_id};
use super::runner::{LocalSeedSyncMode, SeedContinuityLocalInput, seed_continuity_local};
use super::tests_v9::build_v9_showcase_source;
use super::tests_v9_repairs::minimal_owner_and_todo_source;
use super::verify::{VerifySeedLocalInput, verify_seed_local};

fn seed_customised_self_contact(
    db: &mut impl tearleads_client::ports::StoragePort,
    local_id: &str,
    contacts_id: &str,
    user_id: &str,
    enc_pub_b64: &str,
) -> String {
    let doc = create_document_with_peer_id(88).unwrap();
    initialize_document_kind(&doc, "contact").unwrap();
    let mut fields = StringMap::new();
    fields.insert("firstName".to_owned(), Some("Alex".to_owned()));
    fields.insert("isSelf".to_owned(), Some("1".to_owned()));
    fields.insert("userId".to_owned(), Some(user_id.to_owned()));
    fields.insert(
        "encapsulationPublicKey".to_owned(),
        Some(enc_pub_b64.to_owned()),
    );
    fields.insert("notes".to_owned(), Some("Custom user bio".to_owned()));
    write_structured_fields(&doc, &fields).unwrap();
    add_document_attachments(
        &doc,
        &[DocumentAttachment {
            slot_id: "user-custom-photo".to_owned(),
            name: "custom-photo.png".to_owned(),
            mime_type: Some("image/png".to_owned()),
            byte_length: 123,
            content_sha256: "a".repeat(64),
        }],
    )
    .unwrap();
    let snap = export_full_history_snapshot(&doc).unwrap();
    let vv = encode_version_vector(&doc);
    let doc_id = derive_stable_document_id(local_id);
    upsert_document(
        db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(doc_id.clone()),
            access_epoch: 1,
            access_state_hash: Some("hash-custom".to_owned()),
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: Some("0/5".to_owned()),
            pending_base_version: Some(vv.clone()),
            pull_continuation: None,
            peer_salt: None,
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
                local_id: local_id.to_owned(),
                snapshot: encode_base64(&snap),
                end_version_vector: vv,
                revision: "rev-custom".to_owned(),
                updated_at: "2026-04-01T00:00:00.000Z".to_owned(),
            },
            None,
        )
        .unwrap()
    );
    replace_document_container_links(db, &doc_id, &[contacts_id], "2026-04-01T00:00:00.000Z")
        .unwrap();
    let _ = materialize_document_projections(
        db,
        &doc,
        &DocumentMaterializationInput {
            local_id,
            document_id: Some(&doc_id),
            container_id: Some(contacts_id),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-04-01T00:00:00.000Z",
        },
    )
    .unwrap();
    doc_id
}

#[test]
fn local_seed_preserves_customised_self_contact_fields_and_extra_attachments_and_verifies() {
    let dir = TempTestDir::new("seed-v9-custom-self");
    let mut db = open_chacha_db(&dir, "custom-self.db", 91);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [51_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);
    let self_local = "self_contact_v1_customfp";
    let _ = seed_customised_self_contact(&mut db, self_local, &contacts_id, "user-maya", "enc-1");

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
        runtime_peer_seed: Some("device-seed-custom"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    let recon = reconstruct_document_from_storage(&mut db, "documents", self_local, 1).unwrap();
    let fields = read_raw_structured_fields(&recon.doc);
    assert_eq!(
        fields.get("firstName"),
        Some(&RawFieldValue::String("Alex".to_owned())),
        "customised firstName must not be overwritten"
    );
    assert_eq!(
        fields.get("notes"),
        Some(&RawFieldValue::String("Custom user bio".to_owned())),
        "extra user field must be preserved"
    );
    assert_eq!(
        fields.get("lastName"),
        Some(&RawFieldValue::String("Reyes".to_owned())),
        "empty fixture field must be filled"
    );
    assert_eq!(
        fields.get("email"),
        Some(&RawFieldValue::String("maya@reyes.example".to_owned()))
    );
    let atts = list_document_attachments(&recon.doc);
    assert_eq!(
        atts.len(),
        3,
        "extra user photo plus 2 fixture photos must coexist"
    );
    assert!(atts.iter().any(|a| a.slot_id == "user-custom-photo"));

    // Verification must succeed on the merged customised self-contact.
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
    assert!(verified.documents_verified >= 3);
}

#[test]
fn local_seed_backfills_missing_folder_icon_on_v8_to_v9_reseed_and_queues_placement_intent() {
    let dir = TempTestDir::new("seed-v9-v8-reseed");
    let mut db = open_chacha_db(&dir, "v8-reseed.db", 92);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [52_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);

    // Pre-seed a v8 `Family` folder with `icon: None` at the deterministic folder ID.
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

    // Seed v9 showcase dataset (Family has icon `theme:users` and links Rosa -> Family/Health/Mom).
    let mut source = build_v9_showcase_source();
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
        runtime_peer_seed: Some("device-seed-v8-reseed"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let report = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();
    assert_eq!(report.folders_existing, 1);
    assert_eq!(
        get_container(&mut db, &family_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:users"),
        "v8 folder without icon must be backfilled from v9 spec"
    );

    // `verify_seed_local` must succeed on the upgraded v8->v9 workspace.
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

    // Linked document (`rosa-reyes`, which has a deterministic server document_id) must
    // have a durable `document.placement` local intent queued so multi-folder links sync.
    let rosa_local =
        super::deterministic::seed_local_id(&key, "root-1", &report.dataset_sha256, "contact/0")
            .unwrap();
    let rosa_doc_id = derive_stable_document_id(&rosa_local);
    let intent =
        get_local_intent(&mut db, LocalIntentLane::DocumentPlacement, &rosa_doc_id).unwrap();
    assert!(
        intent.is_some(),
        "expected durable document.placement intent for linked document {rosa_doc_id}"
    );
}

#[test]
fn verify_content_tolerates_absent_todo_assignee_across_non_roster_to_roster_sequence() {
    use super::document_builder::{SeedDocumentBuildInput, build_seeded_loro_document};
    use super::documents::{
        continuity_seed_tag, resolve_seed_document_for_account, seed_file_document,
    };
    use super::spec::load_continuity_assets;
    use super::verify_content::check_document_content_with_seed_tag;

    let mut source = minimal_owner_and_todo_source();
    let loaded = load_continuity_assets(&mut source).unwrap();
    let raw_todo = seed_file_document(&loaded.spec.files[0], "file/0").unwrap();
    let local_id = "todo-non-roster-then-roster";
    let doc_id = derive_stable_document_id(local_id);

    // Step 1: seeded WITHOUT `--roster` (member `carlos-reyes` assignee omitted).
    let no_roster =
        resolve_seed_document_for_account(&raw_todo, &doc_id, "2026-04-01", &|_| None).unwrap();
    let tag = continuity_seed_tag(&no_roster, &[]);
    let built = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id,
        document: &no_roster,
        attachments: &[],
        seed_tag: Some(&tag),
        signing_private_key: &[61_u8; 32],
        writer_user_id: "user-maya",
        timestamp_iso: "2026-04-01T00:00:00.000Z",
        strict_validation: true,
    })
    .unwrap();

    // Step 2: verified WITH `--roster` admitted member `carlos-reyes` -> `"user-carlos"`.
    let with_roster = resolve_seed_document_for_account(&raw_todo, &doc_id, "2026-04-01", &|cid| {
        (cid == "carlos-reyes").then(|| "user-carlos".to_owned())
    })
    .unwrap();
    check_document_content_with_seed_tag(&with_roster, &tag, &[], &built.doc, "user-maya").unwrap();

    // Tampering with a PRESENT assignee (e.g., seeded with `"user-carlos"` vs `"user-other"`)
    // must still fail verification.
    let built_with_assignee = build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id,
        document: &with_roster,
        attachments: &[],
        seed_tag: Some(&tag),
        signing_private_key: &[61_u8; 32],
        writer_user_id: "user-maya",
        timestamp_iso: "2026-04-01T00:00:00.000Z",
        strict_validation: true,
    })
    .unwrap();
    let wrong_roster =
        resolve_seed_document_for_account(&raw_todo, &doc_id, "2026-04-01", &|cid| {
            (cid == "carlos-reyes").then(|| "user-wrong".to_owned())
        })
        .unwrap();
    assert!(
        check_document_content_with_seed_tag(
            &wrong_roster,
            &tag,
            &[],
            &built_with_assignee.doc,
            "user-maya",
        )
        .is_err()
    );
}

fn remove_owner_photo_via_session(
    db: &mut impl tearleads_client::ports::StoragePort,
    self_local: &str,
    contacts_id: &str,
    slot_id: &str,
) {
    use crate::editing::{
        DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
        OpenDocumentSessionOptions,
    };
    use crate::test_support::TestRng;
    let mut mgr = DocumentSessionManager::new();
    let mut rng = TestRng(93);
    let mut opts =
        OpenDocumentSessionOptions::new(self_local.to_owned(), 93, "2026-04-02T00:00:00.000Z");
    opts.container_id = Some(contacts_id.to_owned());
    opts.organization_id = Some("org-1".to_owned());
    let _ = mgr.open_session(db, &mut rng, &opts).unwrap();
    let _ = mgr
        .apply_edit(
            db,
            &mut rng,
            self_local,
            &DocumentSessionEdit::RemoveAttachments {
                slot_ids: vec![slot_id.to_owned()],
            },
            DocumentSessionCommitMode::Immediate,
            "2026-04-02T00:00:01.000Z",
        )
        .unwrap();
}

#[test]
fn local_seed_respects_removed_owner_photo_across_same_tag_second_device_changed_tag_and_verify() {
    use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
    use tearleads_client::repos::attachments::list_attachment_blob_projections;

    let dir = TempTestDir::new("seed-v9-detached-owner-photo");
    let mut db = open_chacha_db(&dir, "detached-owner.db", 93);
    let mut blobs = MemoryBlobStore::new();
    let clock = FixedClock(1_775_001_600_000);
    let key = [53_u8; 32];
    seed_container(&mut db, "root-1", "org-1", None, true);
    let contacts_id = seed_system_container_id(&key, "root-1", "contacts").unwrap();
    seed_container(&mut db, &contacts_id, "org-1", Some("root-1"), false);
    let self_local = "self_contact_v1_detachfp";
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
        runtime_peer_seed: Some("device-seed-detach"),
        sync_mode: LocalSeedSyncMode::DeviceFirstSync,
    };
    let verify_in = VerifySeedLocalInput {
        root_id: "root-1",
        writer_user_id: "user-maya",
        signing_private_key: &key,
        epoch1_user_encryption_secret_key: None,
        verify_folders_reference_date: Some("2026-04-01"),
        expect_member_additions: false,
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
    };
    let _ = seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input).unwrap();

    // Remove the non-portrait photo through the real editing session path.
    let projs_before = list_attachment_blob_projections(&mut db, self_local).unwrap();
    let removed_slot = projs_before
        .iter()
        .find(|p| p.slot_id != "contact-photos:portrait")
        .unwrap()
        .slot_id
        .clone();
    remove_owner_photo_via_session(&mut db, self_local, &contacts_id, &removed_slot);

    // 1. Same-dataset reseed on device 1 preserves removal and passes verify.
    assert_eq!(
        seed_continuity_local(&mut db, &mut blobs, &clock, &mut source, &input)
            .unwrap()
            .attachments_written,
        0
    );
    assert_eq!(
        verify_seed_local(&mut db, &mut blobs, &mut source, &verify_in)
            .unwrap()
            .attachments_verified,
        1
    );

    // 2. Changed seed_tag on device 1 skips detached slot in Loro and blobs, and verifies.
    let mut updated =
        super::tests_v9_repairs::minimal_owner_and_todo_source_with_email("maya.v2@reyes.example");
    assert_eq!(
        seed_continuity_local(&mut db, &mut blobs, &clock, &mut updated, &input)
            .unwrap()
            .attachments_written,
        0
    );
    let recon = reconstruct_document_from_storage(&mut db, "documents", self_local, 1).unwrap();
    assert_eq!(list_document_attachments(&recon.doc).len(), 1);
    assert_eq!(
        verify_seed_local(&mut db, &mut blobs, &mut updated, &verify_in)
            .unwrap()
            .attachments_verified,
        1
    );

    // 3. Second device (no local detached_at row, matching seed_tag) must not revive it.
    let _ = db
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_attachment_blob_projection" WHERE local_id = ?1 AND slot_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(self_local.to_owned()),
                SqlValue::Text(removed_slot),
            ],
        })
        .unwrap();
    assert_eq!(
        seed_continuity_local(&mut db, &mut blobs, &clock, &mut updated, &input)
            .unwrap()
            .attachments_written,
        0
    );
    let recon2 = reconstruct_document_from_storage(&mut db, "documents", self_local, 1).unwrap();
    assert_eq!(list_document_attachments(&recon2.doc).len(), 1);
}
