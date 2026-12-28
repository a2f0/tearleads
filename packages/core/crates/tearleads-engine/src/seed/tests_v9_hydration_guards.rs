//! Regression tests for second-device UUID-keyed owner self-contact lookup,
//! undownloaded owner contact hydration guard, and undownloaded remote folder
//! metadata guards for icon and `primaryDocumentId` backfill.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::projectors::RawFieldValue;
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::canonical::StringMap;

use crate::crdt::document_shape::{
    initialize_document_kind, list_document_attachments, read_document_kind,
    read_raw_structured_fields, write_structured_fields,
};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_version_vector,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DocumentSessionManager, OpenDocumentSessionOptions,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::test_support::TestRng;

use super::deterministic::{derive_stable_document_id, seed_folder_id};
use super::runner::SeedContinuityLocalInput;
use super::tests_v9::build_v9_showcase_source;
use super::tests_v9_helpers::{
    V9LocalHarness, read_container_meta_string, save_v9_doc_checkpoint, v9_base_doc_record,
    v9_folder_record, v9_local_input, v9_verify_input,
};
use super::verify::VerifySeedLocalInput;

fn seed_input<'a>(
    key: &'a [u8; 32],
    self_local: Option<&'a str>,
    peer_seed: &'a str,
) -> SeedContinuityLocalInput<'a> {
    SeedContinuityLocalInput {
        owner_self_contact_local_id: self_local,
        ..v9_local_input(key, peer_seed)
    }
}

fn verify_input<'a>(key: &'a [u8; 32], self_local: Option<&'a str>) -> VerifySeedLocalInput<'a> {
    VerifySeedLocalInput {
        owner_self_contact_local_id: self_local,
        ..v9_verify_input(key)
    }
}

fn remote_doc_record(app_kind: &str, local_id: &str, doc_id: &str, vv: String) -> DocumentRecord {
    let mut rec = v9_base_doc_record(
        app_kind,
        local_id,
        Some(doc_id.to_owned()),
        vv,
        "2026-03-01T00:00:00.000Z",
    );
    rec.access_state_hash = Some("manifest-hash-1".to_owned());
    rec.peer_salt = Some("salt".to_owned());
    rec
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
    upsert_document(
        db,
        &remote_doc_record(
            CONTAINER_METADATA_APP_KIND,
            folder_id,
            &format!("meta-{folder_id}"),
            vv,
        ),
    )
    .unwrap();
    let _ = save_v9_doc_checkpoint(
        db,
        CONTAINER_METADATA_APP_KIND,
        folder_id,
        &doc,
        "remote-meta-v1",
        "2026-03-02T00:00:00.000Z",
    );
}

#[test]
fn local_seed_merges_and_verifies_uuid_keyed_owner_self_contact() {
    let (mut h, key) = V9LocalHarness::new("seed-v9-uuid-owner-merge", "uuid-owner.db", 91, 51);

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
    upsert_document(
        &mut h.db,
        &remote_doc_record("documents", &owner_doc_id, &owner_doc_id, vv),
    )
    .unwrap();
    let _ = save_v9_doc_checkpoint(
        &mut h.db,
        "documents",
        &owner_doc_id,
        &doc,
        "remote-v1",
        "2026-03-01T00:00:00.000Z",
    );
    let _ = materialize_document_projections(
        &mut h.db,
        &doc,
        &DocumentMaterializationInput {
            local_id: &owner_doc_id,
            document_id: Some(&owner_doc_id),
            container_id: Some(&h.contacts_id),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-03-01T00:00:00.000Z",
        },
    )
    .unwrap();
    replace_document_container_links(
        &mut h.db,
        &owner_doc_id,
        &[h.contacts_id.as_str()],
        "2026-03-01T00:00:00.000Z",
    )
    .unwrap();

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, Some(self_local), "device-2-uuid-owner");
    let _ = h.seed(&mut source, &input);

    // Must NOT create a duplicate row keyed by `self_contact_v1_*`.
    assert!(
        get_document(&mut h.db, "documents", self_local)
            .unwrap()
            .is_none()
    );
    let recon =
        reconstruct_document_from_storage(&mut h.db, "documents", &owner_doc_id, 1).unwrap();
    let fields = read_raw_structured_fields(&recon.doc);
    assert_eq!(
        fields.get("firstName"),
        Some(&RawFieldValue::String("Maya".to_owned()))
    );
    assert_eq!(list_document_attachments(&recon.doc).len(), 2);
    let _ = h.verify(&mut source, &verify_input(&key, Some(self_local)));
}

#[test]
fn local_seed_skips_undownloaded_remote_owner_self_contact() {
    let (mut h, key) = V9LocalHarness::new(
        "seed-v9-undownloaded-owner",
        "undownloaded-owner.db",
        92,
        52,
    );

    let self_local = "self_contact_v1_seconddevice02";
    let owner_doc_id = derive_stable_document_id(self_local);
    // Listed remote row with empty snapshot and no checkpoint/tail yet.
    upsert_document(
        &mut h.db,
        &remote_doc_record("documents", &owner_doc_id, &owner_doc_id, String::new()),
    )
    .unwrap();

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, Some(self_local), "device-2-undownloaded");
    let _ = h.seed(&mut source, &input);

    assert!(
        get_document(&mut h.db, "documents", self_local)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        list_queued_history_updates(&mut h.db, "documents", &owner_doc_id)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        get_document(&mut h.db, "documents", &owner_doc_id)
            .unwrap()
            .unwrap()
            .snapshot_end_version,
        ""
    );
    // Immediate post-seed verification must tolerate the deliberately skipped
    // undownloaded remote self-contact instead of failing before hydration finishes.
    let _ = h.verify(&mut source, &verify_input(&key, Some(self_local)));
}

#[test]
fn local_seed_renames_uuid_keyed_organization_profile_in_place() {
    let (mut h, key) =
        V9LocalHarness::new("seed-v9-uuid-org-profile", "uuid-org-profile.db", 94, 54);

    let org_preferred = "org-profile:org-1";
    let org_doc_id = derive_stable_document_id(org_preferred);
    let doc = create_document_with_peer_id(22).unwrap();
    initialize_document_kind(&doc, "organization_profile").unwrap();
    let mut initial = StringMap::new();
    initial.insert("name".to_owned(), Some("Personal Org".to_owned()));
    write_structured_fields(&doc, &initial).unwrap();
    doc.commit();
    let vv = encode_version_vector(&doc);
    upsert_document(
        &mut h.db,
        &remote_doc_record("documents", &org_doc_id, &org_doc_id, vv),
    )
    .unwrap();
    let _ = save_v9_doc_checkpoint(
        &mut h.db,
        "documents",
        &org_doc_id,
        &doc,
        "remote-org-v1",
        "2026-03-01T00:00:00.000Z",
    );

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, None, "device-2-uuid-org");
    let _ = h.seed(&mut source, &input);

    assert!(
        get_document(&mut h.db, "documents", org_preferred)
            .unwrap()
            .is_none()
    );
    let recon = reconstruct_document_from_storage(&mut h.db, "documents", &org_doc_id, 1).unwrap();
    assert_eq!(
        read_raw_structured_fields(&recon.doc).get("name"),
        Some(&RawFieldValue::String("Reyes-Okafor Household".to_owned()))
    );
}

#[test]
fn local_seed_merges_deferred_birth_you_contact_without_stranding_initial_edits() {
    let (mut h, key) = V9LocalHarness::new(
        "seed-v9-deferred-birth-you",
        "deferred-birth-you.db",
        95,
        55,
    );

    // Create unsynced `"You"` self-contact exactly as systemBootstrapRun /
    // contactStoreInitialization does before Contacts syncs (`defer_initial_update = true`).
    let self_local = "self_contact_v1_deferredbirth";
    let mut mgr = DocumentSessionManager::new();
    let mut rng = TestRng(95);
    let mut opts =
        OpenDocumentSessionOptions::new(self_local.to_owned(), 95, "2026-04-01T00:00:00.000Z");
    opts.document_kind = "contact".to_owned();
    opts.container_id = Some(h.contacts_id.clone());
    opts.organization_id = Some("org-1".to_owned());
    opts.create_if_missing = true;
    opts.defer_initial_update = true;
    opts.initial_fields
        .insert("firstName".to_owned(), "You".to_owned());
    opts.initial_fields
        .insert("isSelf".to_owned(), "1".to_owned());
    let _ = mgr.open_session(&mut h.db, &mut rng, &opts).unwrap();
    assert_eq!(
        list_queued_history_updates(&mut h.db, "documents", self_local)
            .unwrap()
            .len(),
        0
    );

    let mut source = build_v9_showcase_source();
    let input = seed_input(&key, Some(self_local), "device-deferred-birth");
    let _ = h.seed(&mut source, &input);

    // Replay ONLY the queued updates onto an empty LoroDoc (as a remote peer
    // downloading from `POST /documents` does). Without exporting from the stored
    // `pending_base_version`, the held birth (`document_kind`, `isSelf`) is stranded.
    let queued = list_queued_history_updates(&mut h.db, "documents", self_local).unwrap();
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
    let (mut h, key) = V9LocalHarness::new(
        "seed-v9-undownloaded-folder-meta",
        "undownloaded-folder-meta.db",
        93,
        53,
    );

    let family_id = seed_folder_id(&key, "root-1", "Family").unwrap();
    let mom_id = seed_folder_id(&key, &family_id, "Mom").unwrap();
    for (id, parent) in [(&family_id, "root-1"), (&mom_id, family_id.as_str())] {
        upsert_container(
            &mut h.db,
            &v9_folder_record(
                id,
                parent,
                None,
                Some(format!("meta-{id}")),
                "2026-03-01T00:00:00.000Z",
                Some("2026-03-01T00:00:00.000Z"),
            ),
        )
        .unwrap();
    }
    // Mom has an empty-vv metadata placeholder row; Family has none at all.
    upsert_document(
        &mut h.db,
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
    let _ = h.seed(&mut source, &input);

    // Neither folder may have queued metadata writes before remote metadata downloads.
    assert_eq!(
        get_container(&mut h.db, &family_id).unwrap().unwrap().icon,
        None
    );
    assert_eq!(
        get_container(&mut h.db, &mom_id).unwrap().unwrap().icon,
        None
    );
    assert_eq!(
        list_queued_history_updates(&mut h.db, CONTAINER_METADATA_APP_KIND, &family_id)
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        list_queued_history_updates(&mut h.db, CONTAINER_METADATA_APP_KIND, &mom_id)
            .unwrap()
            .len(),
        0
    );

    // Once remote metadata finishes downloading (non-empty vv, unset icon/primaryDocumentId),
    // a subsequent reseed backfills both icon and primaryDocumentId cleanly.
    seed_downloaded_folder_meta(&mut h.db, &family_id, "Family");
    seed_downloaded_folder_meta(&mut h.db, &mom_id, "Mom");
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
        get_container(&mut h.db, &mom_id)
            .unwrap()
            .unwrap()
            .icon
            .as_deref(),
        Some("theme:user")
    );
    let primary = read_container_meta_string(&mut h.db, &mom_id, "primaryDocumentId");
    assert!(primary.as_deref().is_some_and(|s| !s.is_empty()));
}
