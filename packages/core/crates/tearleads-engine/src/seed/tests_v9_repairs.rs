//! Local regression tests for schema v9 review repairs:
//! - Pre-existing app-bootstrapped `"You"` self-contact merge & delta queueing
//! - Local `org-profile` rename queueing a `QueuedLocal` delta & preserving tail renames

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::StoragePort;
use tearleads_client::projectors::RawFieldValue;
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::documents::{
    get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
    list_queued_history_updates,
};
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{
    initialize_document_kind, list_document_attachments, read_raw_structured_fields,
    write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_updates_since,
};
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::deterministic::derive_stable_document_id;
use super::runner::SeedContinuityLocalInput;
use super::spec::MemoryAssetSource;
use super::tests_v9_helpers::{
    V9LocalHarness, build_v10_memory_source, save_v9_doc_checkpoint, v9_base_doc_record,
    v9_local_input, v9_verify_input,
};
use super::verify::VerifySeedLocalInput;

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
    build_v10_memory_source(
        seed_json,
        &[
            ("maya.png", vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4]),
            ("maya-extra.jpg", vec![0xFF, 0xD8, 0xFF, 0xE0, 5, 6, 7, 8]),
        ],
    )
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
    let vv = encode_version_vector(&doc);
    let doc_id = synced.then(|| derive_stable_document_id(local_id));
    let mut record = v9_base_doc_record(
        "documents",
        local_id,
        doc_id.clone(),
        vv.clone(),
        "2026-04-01T00:00:00.000Z",
    );
    record.access_state_hash = synced.then(|| "hash-1".to_owned());
    record.last_commit_lsn = synced.then(|| "1".to_owned());
    record.pending_base_version = Some(vv.clone());
    record.peer_salt = synced.then(|| "boot-salt".to_owned());
    record.committed_version = synced.then_some(vv);
    upsert_document(db, &record).unwrap();
    save_v9_doc_checkpoint(
        db,
        "documents",
        local_id,
        &doc,
        "boot-rev-1",
        "2026-04-01T00:00:00.000Z",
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
    let (mut h, key) = V9LocalHarness::root_only("seed-v9-self-merge", "self-merge.db", 81, 31);
    let mut source = minimal_owner_and_todo_source();
    let enc_key = [32_u8; 32];
    let self_local_id = "self_contact_v1_cafebabe";
    let enc_pub_b64 = "QUFB";
    seed_bootstrapped_you_contact(
        &mut h.db,
        self_local_id,
        "user-maya",
        enc_pub_b64,
        true,
        None,
    );
    replace_document_container_links(
        &mut h.db,
        &derive_stable_document_id(self_local_id),
        &[h.contacts_id.as_str()],
        "2026-04-01T00:00:00.000Z",
    )
    .unwrap();

    let input = SeedContinuityLocalInput {
        epoch1_user_encryption_secret_key: Some(&enc_key),
        owner_self_contact_local_id: Some(self_local_id),
        owner_encapsulation_public_key_b64: Some(enc_pub_b64),
        ..v9_local_input(&key, "device-seed-self")
    };
    let r1 = h.seed(&mut source, &input);
    assert_eq!(r1.documents_skipped_existing, 1);
    assert_eq!(r1.attachments_written, 2);

    let recon =
        reconstruct_document_from_storage(&mut h.db, "documents", self_local_id, 1).unwrap();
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
    let queued = list_queued_history_updates(&mut h.db, "documents", self_local_id).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(
        list_pending_attachments(&mut h.db, self_local_id)
            .unwrap()
            .len(),
        2
    );

    // Rerun is idempotent and queues no extra update.
    let r2 = h.seed(&mut source, &input);
    assert_eq!(r2.attachments_written, 0);
    assert_eq!(
        list_queued_history_updates(&mut h.db, "documents", self_local_id)
            .unwrap()
            .len(),
        1
    );

    // Local verification passes on the merged app-bootstrapped self-contact.
    let verified = h.verify(
        &mut source,
        &VerifySeedLocalInput {
            epoch1_user_encryption_secret_key: Some(&enc_key),
            owner_self_contact_local_id: Some(self_local_id),
            owner_encapsulation_public_key_b64: Some(enc_pub_b64),
            ..v9_verify_input(&key)
        },
    );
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
    let vv = encode_version_vector(&doc);
    let mut record = v9_base_doc_record(
        "documents",
        org_local,
        Some(derive_stable_document_id(org_local)),
        vv.clone(),
        "2026-04-01T00:00:00.000Z",
    );
    record.access_state_hash = Some("org-hash-1".to_owned());
    record.last_commit_lsn = Some("1".to_owned());
    record.pending_base_version = Some(vv.clone());
    record.peer_salt = Some("org-salt".to_owned());
    record.committed_version = Some(vv.clone());
    upsert_document(db, &record).unwrap();
    save_v9_doc_checkpoint(
        db,
        "documents",
        org_local,
        &doc,
        "org-rev-1",
        "2026-04-01T00:00:00.000Z",
    );
    (doc, vv)
}

#[test]
fn local_org_profile_rename_queues_delta_and_respects_tail_rename() {
    let (mut h, key) = V9LocalHarness::root_only("seed-v9-org-rename", "org-rename.db", 82, 33);
    let mut source = minimal_owner_and_todo_source();
    let org_local = "org-profile:org-1";
    let (doc, vv) = seed_existing_personal_org_profile(&mut h.db);

    // Append a tail update renaming it to "Custom Household" before seeding.
    let mut tail_patch = StringMap::new();
    tail_patch.insert("name".to_owned(), Some("Custom Household".to_owned()));
    write_structured_fields(&doc, &tail_patch).unwrap();
    let tail_delta = export_updates_since(&doc, Some(&vv)).unwrap();
    append_history_updates(
        &mut h.db,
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

    let input = v9_local_input(&key, "device-seed-org");
    let _ = h.seed(&mut source, &input);
    let after_tail =
        reconstruct_document_from_storage(&mut h.db, "documents", org_local, 1).unwrap();
    assert_eq!(
        read_raw_structured_fields(&after_tail.doc).get("name"),
        Some(&RawFieldValue::String("Custom Household".to_owned())),
        "tail rename must not be clobbered"
    );
    assert_eq!(
        list_queued_history_updates(&mut h.db, "documents", org_local)
            .unwrap()
            .len(),
        0
    );

    // Without a tail rename, seeding renames "Personal Org" AND queues a QueuedLocal delta.
    let (mut h2, _) = V9LocalHarness::root_only("seed-v9-org-rename-2", "org-rename-2.db", 83, 33);
    let _ = seed_existing_personal_org_profile(&mut h2.db);
    let _ = h2.seed(&mut source, &input);
    let renamed = reconstruct_document_from_storage(&mut h2.db, "documents", org_local, 1).unwrap();
    assert_eq!(
        read_raw_structured_fields(&renamed.doc).get("name"),
        Some(&RawFieldValue::String("Reyes-Okafor Household".to_owned()))
    );
    assert_eq!(
        list_queued_history_updates(&mut h2.db, "documents", org_local)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn local_seed_merges_unsynced_you_contact_queues_uploads_and_verifies() {
    let (mut h, key) = V9LocalHarness::new("seed-v9-unsynced-you", "unsynced-you.db", 88, 48);

    // Pre-seed an unsynced device-first `"You"` contact (`document_id: None`).
    let self_local = "self_contact_v1_unsyncedfp";
    seed_bootstrapped_you_contact(
        &mut h.db,
        self_local,
        "user-maya",
        "enc-1",
        false,
        Some(&h.contacts_id),
    );

    let mut source = minimal_owner_and_todo_source();
    let input = SeedContinuityLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        ..v9_local_input(&key, "device-seed-unsynced")
    };
    let report = h.seed(&mut source, &input);
    assert_eq!(report.attachments_written, 2);
    assert_eq!(
        get_document(&mut h.db, "documents", self_local)
            .unwrap()
            .unwrap()
            .document_id,
        None
    );
    let projs = list_attachment_blob_projections(&mut h.db, self_local).unwrap();
    assert_eq!(projs.len(), 2);
    assert!(projs.iter().all(|p| p.blob_id.is_none()));
    assert_eq!(
        list_pending_attachments(&mut h.db, self_local)
            .unwrap()
            .len(),
        2
    );

    let verified = h.verify(
        &mut source,
        &VerifySeedLocalInput {
            owner_self_contact_local_id: Some(self_local),
            owner_encapsulation_public_key_b64: Some("enc-1"),
            ..v9_verify_input(&key)
        },
    );
    assert_eq!(verified.attachments_verified, 2);
}

#[test]
fn local_seed_merges_session_created_tail_only_you_contact_and_verifies() {
    let (mut h, key) = V9LocalHarness::new(
        "seed-v9-session-unsynced-you",
        "session-unsynced-you.db",
        89,
        49,
    );
    let self_local = "self_contact_v1_sessionfp";
    let mut sessions = crate::editing::DocumentSessionManager::new();
    let mut rng = crate::test_support::TestRng(91);
    let mut opts =
        crate::editing::OpenDocumentSessionOptions::new(self_local, 99, "2026-04-01T00:00:00.000Z");
    opts.document_kind = "contact".to_owned();
    opts.container_id = Some(h.contacts_id.clone());
    opts.organization_id = Some(v9_local_input(&key, "tmp").organization_id.to_owned());
    opts.initial_fields = StringMap::from_pairs([
        ("firstName".to_owned(), "You".to_owned()),
        ("isSelf".to_owned(), "1".to_owned()),
        ("userId".to_owned(), "user-maya".to_owned()),
        ("encapsulationPublicKey".to_owned(), "enc-1".to_owned()),
    ]);
    sessions.open_session(&mut h.db, &mut rng, &opts).unwrap();
    // Confirm the session-created contact has tail rows only and NO checkpoint.
    let pre = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
    assert!(pre.checkpoint.is_none());
    assert_eq!(pre.tail_rows.len(), 1);

    let mut source = minimal_owner_and_todo_source();
    let input = SeedContinuityLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        ..v9_local_input(&key, "device-seed-session-unsynced")
    };
    let report = h.seed(&mut source, &input);
    assert_eq!(report.attachments_written, 2);

    // Post-seed checkpoint stays absent until first sync, yet `verify_seed_local`
    // must reconstruct from tail rows and succeed without `Missing stored content`.
    let post = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
    assert!(post.checkpoint.is_none());
    assert!(post.tail_rows.len() >= 2);
    let verified = h.verify(
        &mut source,
        &VerifySeedLocalInput {
            owner_self_contact_local_id: Some(self_local),
            owner_encapsulation_public_key_b64: Some("enc-1"),
            ..v9_verify_input(&key)
        },
    );
    assert_eq!(verified.attachments_verified, 2);
}
