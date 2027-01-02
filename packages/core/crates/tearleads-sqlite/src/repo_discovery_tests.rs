#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::container_reconcile::{
    ContainerMetadataRevalidation, DormantContainerMetadata, clear_dormant_container_metadata,
    list_container_metadata_revalidations, list_dormant_container_metadata_by_org,
    request_container_metadata_revalidation, retain_dormant_container_metadata,
    settle_container_metadata_revalidation,
};
use tearleads_client::repos::document_listing_revalidations::{
    DocumentListingRevalidation, find_document_listing_revalidation,
    forget_unheld_document_listing_revalidations, list_owed_document_listing_revalidations,
    request_document_listing_revalidations, settle_document_listing_revalidation,
};
use tearleads_client::repos::documents::{
    DocumentRecord, replace_document_container_links, upsert_document,
};

use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, delete_tombstone_hold, held_tombstone_retry_delay_ms,
    list_shown_document_container_links, list_tombstone_holds_below,
    list_tombstone_holds_of_document, prune_unlinked_tombstone_holds, save_tombstone_hold,
};

use crate::repo_docs_tests::sample_document;
use crate::test_support::open_db;

#[test]
fn a_tombstone_hold_hides_one_link_and_goes_with_it() {
    let mut db = open_db();
    assert_eq!(held_tombstone_retry_delay_ms(1), 15 * 60 * 1000);
    assert_eq!(held_tombstone_retry_delay_ms(99), 15 * 60 * 1000 * 128);

    let hold = |document_id: &str, attempts, hidden| ContainerDocumentTombstoneHold {
        document_id: document_id.to_owned(),
        container_id: "ctr-1".to_owned(),
        tombstoned_at: "t1".to_owned(),
        attempts,
        hidden,
        updated_at: "t2".to_owned(),
    };
    replace_document_container_links(&mut db, "doc-1", &["ctr-1", "ctr-2"], "t0").unwrap();
    replace_document_container_links(&mut db, "doc-2", &["ctr-1"], "t0").unwrap();
    save_tombstone_hold(&mut db, &hold("doc-1", 0, true)).unwrap();
    save_tombstone_hold(&mut db, &hold("doc-2", 2, true)).unwrap();
    let mut shown = |id: &str| list_shown_document_container_links(&mut db, id).unwrap();
    assert_eq!(shown("doc-1"), ["ctr-2"]);
    assert_eq!(shown("doc-2"), [] as [&str; 0]);

    // A refuted tombstone stays, and shows the link again.
    save_tombstone_hold(&mut db, &hold("doc-2", 3, false)).unwrap();
    assert_eq!(
        list_shown_document_container_links(&mut db, "doc-2").unwrap(),
        ["ctr-1"]
    );
    assert_eq!(
        list_tombstone_holds_below(&mut db, 3).unwrap(),
        [hold("doc-1", 0, true)]
    );
    assert_eq!(
        list_tombstone_holds_below(&mut db, 4).unwrap(),
        [hold("doc-1", 0, true), hold("doc-2", 3, false)]
    );

    // Nor does one stay that hides nothing, if its document is gone.
    save_tombstone_hold(&mut db, &hold("doc-gone", 0, false)).unwrap();
    replace_document_container_links(&mut db, "doc-1", &["ctr-2"], "t3").unwrap();
    assert_eq!(prune_unlinked_tombstone_holds(&mut db).unwrap(), 2);
    assert_eq!(
        list_tombstone_holds_of_document(&mut db, "doc-1").unwrap(),
        []
    );
    delete_tombstone_hold(&mut db, "doc-2", "ctr-2").unwrap();
    assert_eq!(
        list_tombstone_holds_of_document(&mut db, "doc-2").unwrap(),
        [hold("doc-2", 3, false)]
    );
    delete_tombstone_hold(&mut db, "doc-2", "ctr-1").unwrap();
    assert_eq!(
        list_tombstone_holds_of_document(&mut db, "doc-2").unwrap(),
        []
    );
}

#[test]
fn container_metadata_revalidations_and_dormant_metadata() {
    let mut db = open_db();
    request_container_metadata_revalidation(
        &mut db,
        &ContainerMetadataRevalidation {
            document_id: "meta-1".to_owned(),
            advertised_update_count: 10,
            revision: "rev-1".to_owned(),
            requested_at: "t1".to_owned(),
        },
    )
    .unwrap();
    request_container_metadata_revalidation(
        &mut db,
        &ContainerMetadataRevalidation {
            document_id: "meta-1".to_owned(),
            advertised_update_count: 5,
            revision: "rev-2".to_owned(),
            requested_at: "t2".to_owned(),
        },
    )
    .unwrap();
    let revals = list_container_metadata_revalidations(&mut db).unwrap();
    assert_eq!(revals[0].advertised_update_count, 10);
    assert!(!settle_container_metadata_revalidation(&mut db, "meta-1", "rev-1").unwrap());
    assert!(settle_container_metadata_revalidation(&mut db, "meta-1", "rev-2").unwrap());

    retain_dormant_container_metadata(
        &mut db,
        &[DormantContainerMetadata {
            container_id: "ctr-d1".to_owned(),
            organization_id: "org-1".to_owned(),
            retained_at: "t1".to_owned(),
        }],
    )
    .unwrap();
    assert_eq!(
        list_dormant_container_metadata_by_org(&mut db, "org-1")
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        clear_dormant_container_metadata(&mut db, &["ctr-d1".to_owned()]).unwrap(),
        1
    );
}

#[test]
fn document_listing_revalidations_preserve_revision_and_prune_unheld() {
    let mut db = open_db();
    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            document_id: Some("doc-1".to_owned()),
            ..sample_document()
        },
    )
    .unwrap();
    request_document_listing_revalidations(
        &mut db,
        &[
            DocumentListingRevalidation {
                local_id: "loc-1".to_owned(),
                document_id: "doc-1".to_owned(),
                advertised_update_count: 5,
                advertised_access_epoch: 2,
                revision: "rev-1".to_owned(),
                requested_at: "t1".to_owned(),
            },
            DocumentListingRevalidation {
                local_id: "loc-unheld".to_owned(),
                document_id: "doc-unheld".to_owned(),
                advertised_update_count: 1,
                advertised_access_epoch: 1,
                revision: "rev-u".to_owned(),
                requested_at: "t1".to_owned(),
            },
        ],
    )
    .unwrap();
    request_document_listing_revalidations(
        &mut db,
        &[DocumentListingRevalidation {
            local_id: "loc-1".to_owned(),
            document_id: "doc-1".to_owned(),
            advertised_update_count: 4,
            advertised_access_epoch: 2,
            revision: "rev-2".to_owned(),
            requested_at: "t2".to_owned(),
        }],
    )
    .unwrap();
    assert_eq!(
        find_document_listing_revalidation(&mut db, "loc-1", "doc-1")
            .unwrap()
            .unwrap()
            .revision,
        "rev-1"
    );
    replace_document_container_links(&mut db, "doc-1", &["ctr-1"], "t1").unwrap();
    assert_eq!(
        forget_unheld_document_listing_revalidations(&mut db).unwrap(),
        1
    );
    assert_eq!(
        list_owed_document_listing_revalidations(&mut db)
            .unwrap()
            .len(),
        1
    );
    assert!(settle_document_listing_revalidation(&mut db, "loc-1", "rev-1").unwrap());
}
