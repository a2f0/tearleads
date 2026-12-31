//! Regression tests for Round 2 review findings:
//! - Customised self-contact preservation (non-empty user fields, extra fields, extra attachments)
//! - v8-to-v9 local folder icon backfill on existing containers
//! - `linkedDocuments` queueing durable `document.placement` intents for already-synced server docs

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::projectors::RawFieldValue;
use tearleads_client::repos::attachments::list_attachment_blob_projections;
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::documents::{replace_document_container_links, upsert_document};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{
    DocumentAttachment, add_document_attachments, initialize_document_kind,
    list_document_attachments, read_raw_structured_fields, write_structured_fields,
};
use crate::crdt::{create_document_with_peer_id, encode_version_vector};
use crate::editing::DocumentSessionEdit;
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::tail_settlement::reconstruct_document_from_storage;

use super::deterministic::{derive_stable_document_id, seed_folder_id};
use super::runner::SeedContinuityLocalInput;
use super::tests_v9::build_v9_showcase_source;
use super::tests_v9_helpers::{
    V9LocalHarness, apply_v9_session_edit, delete_attachment_projection, save_v9_doc_checkpoint,
    v9_base_doc_record, v9_folder_record, v9_local_input, v9_verify_input,
};
use super::tests_v9_repairs::{
    minimal_owner_and_todo_source, minimal_owner_and_todo_source_with_email,
};
use super::verify::VerifySeedLocalInput;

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
    let vv = encode_version_vector(&doc);
    let doc_id = derive_stable_document_id(local_id);
    let mut record = v9_base_doc_record(
        "documents",
        local_id,
        Some(doc_id.clone()),
        vv.clone(),
        "2026-04-01T00:00:00.000Z",
    );
    record.access_state_hash = Some("hash-custom".to_owned());
    record.last_commit_lsn = Some("0/5".to_owned());
    record.pending_base_version = Some(vv.clone());
    record.committed_version = Some(vv);
    upsert_document(db, &record).unwrap();
    save_v9_doc_checkpoint(
        db,
        "documents",
        local_id,
        &doc,
        "rev-custom",
        "2026-04-01T00:00:00.000Z",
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
    let (mut h, key) = V9LocalHarness::new("seed-v9-custom-self", "custom-self.db", 91, 51);
    let self_local = "self_contact_v1_customfp";
    let _ =
        seed_customised_self_contact(&mut h.db, self_local, &h.contacts_id, "user-maya", "enc-1");

    let mut source = minimal_owner_and_todo_source();
    let input = SeedContinuityLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        ..v9_local_input(&key, "device-seed-custom")
    };
    let _ = h.seed(&mut source, &input);

    let recon = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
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
    let verified = h.verify(
        &mut source,
        &VerifySeedLocalInput {
            owner_self_contact_local_id: Some(self_local),
            owner_encapsulation_public_key_b64: Some("enc-1"),
            ..v9_verify_input(&key)
        },
    );
    assert!(verified.documents_verified >= 3);
}

#[test]
fn local_seed_backfills_missing_folder_icon_on_v8_to_v9_reseed_and_queues_placement_intent() {
    let (mut h, key) = V9LocalHarness::new("seed-v9-v8-reseed", "v8-reseed.db", 92, 52);

    // Pre-seed a v8 `Family` folder with `icon: None` at the deterministic folder ID.
    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    upsert_container(
        &mut h.db,
        &v9_folder_record(
            &family_id,
            "root-1",
            Some("Family"),
            None,
            "2026-01-01T00:00:00.000Z",
            None,
        ),
    )
    .unwrap();

    // Seed v9 showcase dataset (Family has icon `theme:users` and links Rosa -> Family/Health/Mom).
    let mut source = build_v9_showcase_source();
    let input = v9_local_input(&key, "device-seed-v8-reseed");
    let report = h.seed(&mut source, &input);
    assert_eq!(report.folders_existing, 1);
    assert_eq!(
        get_container(&mut h.db, &family_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:users"),
        "v8 folder without icon must be backfilled from v9 spec"
    );

    // `verify_seed_local` must succeed on the upgraded v8->v9 workspace.
    let _ = h.verify(&mut source, &v9_verify_input(&key));

    // Linked document (`rosa-reyes`, which has a deterministic server document_id) must
    // have a durable `document.placement` local intent queued so multi-folder links sync.
    let rosa_local =
        super::deterministic::seed_local_id(&key, "root-1", &report.dataset_sha256, "contact/0")
            .unwrap();
    let rosa_doc_id = derive_stable_document_id(&rosa_local);
    let intent =
        get_local_intent(&mut h.db, LocalIntentLane::DocumentPlacement, &rosa_doc_id).unwrap();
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
    let build_for = |document| {
        build_seeded_loro_document(&SeedDocumentBuildInput {
            local_id,
            document,
            attachments: &[],
            seed_tag: Some(&tag),
            signing_private_key: &[61_u8; 32],
            writer_user_id: "user-maya",
            timestamp_iso: "2026-04-01T00:00:00.000Z",
            runtime_peer_seed: None,
            strict_validation: true,
        })
        .unwrap()
    };
    let built = build_for(&no_roster);

    // Step 2: verified WITH `--roster` admitted member `carlos-reyes` -> `"user-carlos"`.
    let with_roster = resolve_seed_document_for_account(&raw_todo, &doc_id, "2026-04-01", &|cid| {
        (cid == "carlos-reyes").then(|| "user-carlos".to_owned())
    })
    .unwrap();
    check_document_content_with_seed_tag(&with_roster, &tag, &[], &built.doc, "user-maya").unwrap();

    // Tampering with a PRESENT assignee (e.g., seeded with `"user-carlos"` vs `"user-other"`)
    // must still fail verification.
    let built_with_assignee = build_for(&with_roster);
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

#[test]
fn local_seed_respects_removed_owner_photo_across_same_tag_second_device_changed_tag_and_verify() {
    let (mut h, key) =
        V9LocalHarness::new("seed-v9-detached-owner-photo", "detached-owner.db", 93, 53);
    let self_local = "self_contact_v1_detachfp";
    let mut source = minimal_owner_and_todo_source();
    let input = SeedContinuityLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        ..v9_local_input(&key, "device-seed-detach")
    };
    let verify_in = VerifySeedLocalInput {
        owner_self_contact_local_id: Some(self_local),
        owner_encapsulation_public_key_b64: Some("enc-1"),
        ..v9_verify_input(&key)
    };
    let _ = h.seed(&mut source, &input);

    // Remove the non-portrait photo through the real editing session path.
    let projs_before = list_attachment_blob_projections(&mut h.db, self_local).unwrap();
    let removed_slot = projs_before
        .iter()
        .find(|p| p.slot_id != "contact-photos:portrait")
        .unwrap()
        .slot_id
        .clone();
    apply_v9_session_edit(
        &mut h.db,
        self_local,
        &h.contacts_id,
        93,
        &DocumentSessionEdit::RemoveAttachments {
            slot_ids: vec![removed_slot.clone()],
        },
    );

    // 1. Same-dataset reseed on device 1 preserves removal and passes verify.
    assert_eq!(h.seed(&mut source, &input).attachments_written, 0);
    assert_eq!(h.verify(&mut source, &verify_in).attachments_verified, 1);

    // 2. Changed seed_tag on device 1 skips detached slot in Loro and blobs, and verifies.
    let mut updated = minimal_owner_and_todo_source_with_email("maya.v2@reyes.example");
    assert_eq!(h.seed(&mut updated, &input).attachments_written, 0);
    let recon = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
    assert_eq!(list_document_attachments(&recon.doc).len(), 1);
    assert_eq!(h.verify(&mut updated, &verify_in).attachments_verified, 1);

    // 3. Second device (no local detached_at row, matching seed_tag) must not revive it.
    delete_attachment_projection(&mut h.db, self_local, &removed_slot);
    assert_eq!(h.seed(&mut updated, &input).attachments_written, 0);
    let recon2 = reconstruct_document_from_storage(&mut h.db, "documents", self_local, 1).unwrap();
    assert_eq!(list_document_attachments(&recon2.doc).len(), 1);
}
