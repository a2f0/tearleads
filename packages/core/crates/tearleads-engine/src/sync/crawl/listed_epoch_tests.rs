//! A listing names the epoch of a note's access manifest. Renewing the note's
//! key raises another number, and must not make a listing look old.

use serde_json::{Value, json};
use tearleads_client::repos::document_listing_revalidations::find_document_listing_revalidation;
use tearleads_client::repos::documents::{
    get_document, list_document_container_links, upsert_document,
};
use tearleads_client::repos::verdicts::record_committed_seed_progress;
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::crawl::containers_docs::{DocumentLanePageApplyInput, apply_document_lane_page};
use crate::sync::crawl::containers_types::DocumentLaneCrawlOutcome;
use crate::sync::crawl::containers_wire::ContainerDocumentSummaryWire;
use crate::sync::documents::document_link_set_helpers::persist_link_set_local_ack;
use crate::sync::ids::ContainerId;
use crate::sync::placements::held_placements::{
    VerifiedDocumentHeadRef, settle_document_by_verified_head,
};
use crate::sync::runner::executor_doc_adopt_tests::{
    NOW, apply_single_listed_doc_with_wm, seed_projection,
};
use crate::sync::runner::executor_doc_purge::sync_document_access_metadata;
use crate::sync::transport::manifest_epoch::ManifestEpoch;
use crate::test_support::{TestRng, read_document_head, seed_container, seed_document_stub};

fn head(key_epoch: u32, manifest_epoch: i64, links: &[&str]) -> Value {
    json!({
        "contentKeyBundle": { "contentKeyEpoch": key_epoch },
        "documentManifest": {
            "manifestHash": format!("mh-{manifest_epoch}"),
            "state": {
                "organizationId": "org-1",
                "documentId": "doc-1",
                "epoch": manifest_epoch,
                "linkedContainerIds": links,
            }
        }
    })
}

/// A listing names a head in which the note `document_id` is in `folders`, and the
/// device reads it. The listing alone moves nothing.
pub(in crate::sync) fn read_listed_head(
    db: &mut NativeSqliteConnection,
    listed_in: &str,
    document_id: &str,
    folders: &[&str],
) {
    let before = list_document_container_links(db, document_id).unwrap();
    let listed = apply_single_listed_doc_with_wm(db, listed_in, document_id, folders, None, None);
    assert_eq!(listed.discovered_document_ids, [document_id]);
    let links = list_document_container_links(db, document_id).unwrap();
    assert_eq!(links, before);
    read_document_head(db, "documents", document_id, 1, folders);
}

/// A device whose note finished a sync with one update at `head`.
fn synced_device(head: &Value) -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_000).unwrap();
    for folder in ["shared", "archive"] {
        seed_container(&mut db, folder, "org-1", Some("root"), false);
    }
    seed_document_stub(&mut db, "documents", "loc-1", "doc-1");
    seed_projection(&mut db, "loc-1", Some("doc-1"), "shared");
    let mut record = get_document(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();
    "v1".clone_into(&mut record.snapshot_end_version);
    let _ = upsert_document(&mut db, &record).unwrap();
    record_committed_seed_progress(
        &mut db,
        "documents",
        "loc-1",
        "doc-1",
        "upd-1",
        "v1",
        "judge",
    )
    .unwrap();
    sync_document_access_metadata(
        &mut db,
        "documents",
        "loc-1",
        "doc-1",
        crate::sync::held_placements::VerifiedDocumentHeadRef::from_verified(head),
        NOW,
    )
    .unwrap();
    db
}

fn list_note(
    db: &mut NativeSqliteConnection,
    folder: &str,
    manifest_epoch: i64,
    update_count: i64,
    links: &[&str],
) -> Vec<String> {
    let item = ContainerDocumentSummaryWire {
        id: "doc-1".to_owned(),
        linked_container_ids: links.iter().map(|id| (*id).to_owned()).collect(),
        current_access_epoch: manifest_epoch,
        current_access_state_hash: format!("mh-{manifest_epoch}"),
        effective_access_level: "write".to_owned(),
        update_count,
        has_missing_blob_bytes: false,
        created_at: NOW.to_owned(),
        updated_at: NOW.to_owned(),
    };
    let mut outcome = DocumentLaneCrawlOutcome::default();
    let lane = ContainerSyncLane::Documents(folder.to_owned());
    assert!(
        apply_document_lane_page(
            db,
            &mut TestRng(7),
            &DocumentLanePageApplyInput {
                container_id: ContainerId::new(folder),
                lane_key: &lane,
                app_kind: "documents",
                items: &[item],
                tombstones: &[],
                next_watermark: None,
                settle_revision: None,
                now_iso: NOW,
            },
            &mut outcome,
        )
        .unwrap()
    );
    outcome.discovered_document_ids
}

/// Update count and manifest epoch of the read that the note owes.
fn owed_read(db: &mut NativeSqliteConnection) -> Option<(i64, i64)> {
    find_document_listing_revalidation(db, "loc-1", "doc-1")
        .unwrap()
        .map(|read| (read.advertised_update_count, read.advertised_access_epoch))
}

#[test]
fn a_peers_edit_after_a_key_renewal_is_read_from_the_listing() {
    let mut db = synced_device(&head(2, 1, &["shared"]));
    let asked = list_note(&mut db, "shared", 1, 2, &["shared"]);
    assert_eq!(asked, ["doc-1"]);
    assert_eq!(owed_read(&mut db), Some((2, 1)));
}

#[test]
fn a_peers_move_after_several_key_renewals_reaches_the_new_folder() {
    let mut db = synced_device(&head(4, 1, &["shared"]));
    let asked = list_note(&mut db, "archive", 3, 1, &["archive"]);
    assert_eq!(asked, ["doc-1"]);
    assert_eq!(
        list_document_container_links(&mut db, "doc-1").unwrap(),
        ["shared"]
    );
    let next = head(4, 3, &["archive"]);
    let next_ref = VerifiedDocumentHeadRef::from_verified(&next);
    let is_settled =
        settle_document_by_verified_head(&mut db, "documents", "loc-1", "doc-1", next_ref, NOW);
    assert!(is_settled.unwrap());
    assert_eq!(
        list_document_container_links(&mut db, "doc-1").unwrap(),
        ["archive"]
    );
}

#[test]
fn a_note_that_is_up_to_date_after_a_key_renewal_is_not_read_again() {
    let mut db = synced_device(&head(2, 1, &["shared"]));
    let asked = list_note(&mut db, "shared", 1, 1, &["shared"]);
    assert_eq!(asked, Vec::<String>::new());
    assert_eq!(owed_read(&mut db), None);
}

#[test]
fn an_older_listing_owes_the_read_but_moves_no_folder_and_no_right() {
    let mut db = synced_device(&head(1, 3, &["archive"]));
    let asked = list_note(&mut db, "shared", 2, 2, &["shared"]);
    assert_eq!(asked, ["doc-1"]);
    assert_eq!(owed_read(&mut db), Some((2, 2)));
    assert_eq!(
        list_document_container_links(&mut db, "doc-1").unwrap(),
        ["archive"]
    );
    let row = get_document(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(
        (row.access_epoch, row.access_state_hash.as_deref()),
        (3, Some("mh-3"))
    );
}

#[test]
fn another_access_state_owes_the_read_at_the_same_update_count() {
    let mut db = synced_device(&head(1, 1, &["shared"]));
    let asked = list_note(&mut db, "shared", 2, 1, &["shared", "archive"]);
    assert_eq!(asked, ["doc-1"]);
    assert_eq!(owed_read(&mut db), Some((1, 2)));
}

#[test]
fn a_link_change_stores_the_manifest_epoch_under_a_renewed_key() {
    let mut db = synced_device(&head(5, 1, &["shared"]));
    let next = head(5, 2, &["archive"]);
    persist_link_set_local_ack(
        &mut db,
        "documents",
        "doc-1",
        &["archive".to_owned()],
        "mh-2",
        ManifestEpoch::of_projection(&next).unwrap(),
        NOW,
    )
    .unwrap();
    let row = get_document(&mut db, "documents", "loc-1")
        .unwrap()
        .unwrap();
    assert_eq!(row.access_epoch, 2);
}
