//! Which folder names stay on this device when a listing says that folders are gone.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::containers::{
    ContainerRecord, TombstoneReason, get_container, upsert_container,
};
use tearleads_client::repos::watermarks::ContainerSyncLane;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::crawl::container_restorations::containers_batch_entry::LatePages;
use crate::sync::crawl::containers_apply::{
    PageApplication, ParentLanePageApplyOptions, apply_parent_lane_page,
};
use crate::sync::crawl::containers_types::ParentLaneCrawlOutcome;
use crate::sync::crawl::containers_wire::ContainerTombstoneWire;

const NOW: &str = "2026-12-19T12:00:00.000Z";

fn folder(storage: &mut NativeSqliteConnection, id: &str, parent_id: Option<&str>) {
    let folder = ContainerRecord {
        id: id.to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: parent_id.map(str::to_owned),
        metadata_document_id: Some(format!("meta-{id}")),
        system_slot: None,
        display_name: Some(format!("Name of {id}")),
        icon: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: parent_id.is_none(),
        local_created_at: NOW.to_owned(),
        local_updated_at: NOW.to_owned(),
        server_created_at: None,
        server_updated_at: None,
    };
    upsert_container(storage, &folder).unwrap();
}

#[test]
fn only_the_name_of_a_folder_that_was_deleted_stays() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_765_000_000_000).unwrap();
    folder(&mut storage, "deleted", None);
    folder(&mut storage, "in-deleted", Some("deleted"));
    folder(&mut storage, "access-lost", None);
    let tombstone = |id: &str, reason| ContainerTombstoneWire {
        container_id: id.to_owned(),
        parent_id: None,
        reason,
        updated_at: NOW.to_owned(),
    };
    let none = StringSet::new();
    let applied = apply_parent_lane_page(
        &mut storage,
        &ParentLanePageApplyOptions {
            lane_key: &ContainerSyncLane::Parent(None),
            expected_parent_id: None,
            next_watermark: None,
            revalidation_revision: "rev-1",
            now_iso: NOW,
            skip_watermark_write: false,
            paused_org_ids: &none,
            extra_preserved_root_ids: &none,
            removals_at_request: None,
            late_pages: LatePages::AskAgain(0),
        },
        &[],
        &[
            tombstone("access-lost", TombstoneReason::AccessRevoked),
            tombstone("deleted", TombstoneReason::Deleted),
        ],
        &mut ParentLaneCrawlOutcome::default(),
        &mut Vec::new(),
    );
    assert_eq!(applied.unwrap(), PageApplication::Applied);
    for id in ["deleted", "in-deleted", "access-lost"] {
        assert_eq!(get_container(&mut storage, id).unwrap(), None, "{id}");
    }
    let found = storage.exec(&SqlQuery {
        sql: r#"SELECT name, state FROM "folders_left_out""#.to_owned(),
        bindings: Vec::new(),
    });
    let rows = found.unwrap().rows;
    assert_eq!(rows.len(), 1, "{rows:?}");
    for (column, value) in [("name", "Name of deleted"), ("state", "name_kept")] {
        let stored = rows[0].columns.get(column).unwrap();
        assert_eq!(*stored, SqlValue::Text(value.to_owned()));
    }
}
