//! Regression tests for refuted-role decoy separation, discovery quarantine
//! preservation, unverified owner gating, and refusal classification.

#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::repos::container_roles::save_container_role_claim;
use tearleads_client::repos::containers::{
    get_container, quarantine_containers_discovery, upsert_container,
};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, get_document, get_document_projection, upsert_document,
    upsert_document_projection,
};
use tearleads_client::repos::refuted_container_roles::list_confirmed_system_folders_with_held_documents;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_client::sync::attention::SyncRefusalCode;
use tearleads_sqlite::NativeSqliteConnection;

use super::SyncError;
use super::containers::container_roles::confirm_signed_container;
use super::coordinator::classify_sync_error;
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND, SystemFolder, release_held_documents,
};
use crate::test_support::{TestRng, seed_container, seed_document_stub};

const NOW: &str = "2026-12-19T00:00:00.000Z";
const LATER: &str = "2026-12-19T00:00:01.000Z";
const ROLE_A: &str = "sys_v1_contacts";
const ROLE_B: &str = "sys_v1_trash";

fn open_db() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_775_520_000_000).unwrap();
    seed_container(&mut db, "root", "org-1", None, true);
    seed_container(&mut db, "looks-a", "org-1", Some("root"), true);
    set_slot(&mut db, "looks-a", Some(ROLE_A));
    db
}

fn set_slot(db: &mut NativeSqliteConnection, cid: &str, slot: Option<&str>) {
    let mut c = get_container(db, cid).unwrap().unwrap();
    c.system_slot = slot.map(str::to_owned);
    upsert_container(db, &c).unwrap();
}

fn add_unsent_note(db: &mut NativeSqliteConnection, cid: &str) {
    seed_document_stub(db, DOCUMENTS_APP_KIND, "note", "doc-note");
    let mut note = get_document(db, DOCUMENTS_APP_KIND, "note")
        .unwrap()
        .unwrap();
    note.document_id = None;
    let _ = upsert_document(db, &note).unwrap();
    upsert_document_projection(
        db,
        &DocumentProjectionRecord {
            local_id: "note".to_owned(),
            document_id: None,
            container_id: Some(cid.to_owned()),
            organization_id: Some("org-1".to_owned()),
            document_kind: "note".to_owned(),
            icon: None,
            title: "Note".to_owned(),
            updated_at: NOW.to_owned(),
        },
        "",
        None,
    )
    .unwrap();
}

fn confirm_empty_head(db: &mut NativeSqliteConnection, cid: &str) {
    confirm_signed_container(
        db,
        &json!({
            "containerId": cid,
            "organizationId": "org-1",
            "parentContainerId": "root",
            "metadataDocumentId": format!("meta-{cid}"),
            "systemSlot": serde_json::Value::Null,
        }),
        LATER,
    )
    .unwrap();
}

#[test]
fn decoy_listing_does_not_overwrite_believed_refuted_role_or_misroute_held_docs() {
    let mut db = open_db();
    seed_container(&mut db, "looks-b", "org-1", Some("root"), true);
    set_slot(&mut db, "looks-b", Some(ROLE_B));
    seed_container(&mut db, "real-a", "org-1", Some("root"), true);
    seed_container(&mut db, "real-b", "org-1", Some("root"), true);
    add_unsent_note(&mut db, "looks-a");

    // Both looks-a (holding unsent note for ROLE_A) and looks-b (ROLE_B) lose their roles.
    confirm_empty_head(&mut db, "looks-a");
    confirm_empty_head(&mut db, "looks-b");

    // Dishonest listing now labels looks-a as ROLE_B while ROLE_B is seeking a signed owner.
    save_container_role_claim(&mut db, "looks-a", Some(ROLE_B)).unwrap();
    confirm_empty_head(&mut db, "looks-a");

    // Confirming real-b must NOT move looks-a's held ROLE_A document into real-b!
    let mut rng = TestRng(7);
    let moved_to_b = release_held_documents(
        &mut db,
        &mut rng,
        &SystemFolder {
            container_id: "real-b",
            organization_id: "org-1",
            system_slot: ROLE_B,
        },
        LATER,
    )
    .unwrap();
    assert!(
        !moved_to_b,
        "decoy check for ROLE_B must not misroute ROLE_A doc"
    );
    assert_eq!(
        get_document_projection(&mut db, "note")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("looks-a")
    );

    // Confirming real-a MUST still release looks-a's held ROLE_A document into real-a!
    let moved_to_a = release_held_documents(
        &mut db,
        &mut rng,
        &SystemFolder {
            container_id: "real-a",
            organization_id: "org-1",
            system_slot: ROLE_A,
        },
        LATER,
    )
    .unwrap();
    assert!(
        moved_to_a,
        "believed ROLE_A binding must survive decoy ROLE_B check"
    );
    assert_eq!(
        get_document_projection(&mut db, "note")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("real-a")
    );
}

#[test]
fn quarantined_refuted_folder_still_releases_held_doc_when_real_folder_confirmed() {
    let mut db = open_db();
    seed_container(&mut db, "real-a", "org-1", Some("root"), true);
    add_unsent_note(&mut db, "looks-a");
    confirm_empty_head(&mut db, "looks-a");

    // Unsigned tombstone revokes looks-a while LocalWorkSurvives preserves the held note.
    let quarantined = quarantine_containers_discovery(&mut db, &[("looks-a", LATER)]).unwrap();
    assert_eq!(quarantined, ["looks-a"]);

    let mut rng = TestRng(9);
    let moved = release_held_documents(
        &mut db,
        &mut rng,
        &SystemFolder {
            container_id: "real-a",
            organization_id: "org-1",
            system_slot: ROLE_A,
        },
        LATER,
    )
    .unwrap();
    assert!(
        moved,
        "held doc in quarantined refuted folder must still release"
    );
    assert_eq!(
        get_document_projection(&mut db, "note")
            .unwrap()
            .and_then(|p| p.container_id)
            .as_deref(),
        Some("real-a")
    );
}

#[test]
fn unverified_remote_folder_with_stored_slot_is_not_treated_as_confirmed_owner() {
    let mut db = open_db();
    seed_container(&mut db, "unverified-remote", "org-1", Some("root"), true);
    set_slot(&mut db, "unverified-remote", Some(ROLE_A));
    let mut ctr = get_container(&mut db, "unverified-remote")
        .unwrap()
        .unwrap();
    ctr.metadata_document_id = Some("meta-unverified".to_owned());
    upsert_container(&mut db, &ctr).unwrap();
    add_unsent_note(&mut db, "looks-a");
    confirm_empty_head(&mut db, "looks-a");

    // unverified-remote has server_created_at IS NOT NULL and no verified metadata doc yet.
    assert!(
        list_confirmed_system_folders_with_held_documents(&mut db, DOCUMENTS_APP_KIND)
            .unwrap()
            .is_empty(),
        "unverified remote folder must not auto-release held docs"
    );

    // Once unverified-remote's signed metadata head is proven, it becomes eligible.
    seed_document_stub(
        &mut db,
        CONTAINER_METADATA_APP_KIND,
        "unverified-remote",
        "meta-unverified",
    );
    let mut meta = get_document(&mut db, CONTAINER_METADATA_APP_KIND, "unverified-remote")
        .unwrap()
        .unwrap();
    meta.access_state_hash = Some("ash-verified".to_owned());
    meta.snapshot_end_version = "v1".to_owned();
    let _ = upsert_document(&mut db, &meta).unwrap();
    assert_eq!(
        list_confirmed_system_folders_with_held_documents(&mut db, DOCUMENTS_APP_KIND).unwrap(),
        vec![(
            "unverified-remote".to_owned(),
            "org-1".to_owned(),
            ROLE_A.to_owned(),
        )]
    );
}

#[test]
fn classify_sync_error_maps_folder_role_refuted_directly() {
    assert_eq!(
        classify_sync_error(&SyncError::FolderRoleRefuted),
        Some(SyncRefusalCode::FolderRoleRefuted)
    );
}
