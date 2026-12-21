//! Regression tests for discovery quarantine preserving folders placed under
//! a removed destination solely by an unsynced local move (or offline-moved create).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use tearleads_client::ports::StringSet;
use tearleads_client::repos::containers::{
    get_container, get_container_tombstone, quarantine_containers_discovery,
    quarantine_containers_discovery_preserving, upsert_container,
};
use tearleads_client::repos::documents::{
    list_document_container_links, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::intents::{
    CANCELLED_HOLD_KIND, LocalIntentHold, LocalIntentLane, LocalIntentRecord,
    LocalIntentSyncStatus, upsert_local_intent,
};

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::{open_migrated_db as open_db, sample_container};
use crate::repo_docs_tests::sample_document;

const T0: &str = "2026-04-01T00:00:00.000Z";
const T1: &str = "2026-04-01T00:01:00.000Z";

fn seed_ctr(db: &mut NativeSqliteConnection, id: &str, parent_id: Option<&str>, synced: bool) {
    let mut rec = sample_container(id, parent_id, "admin", parent_id.is_none());
    rec.metadata_document_id = synced.then(|| format!("meta-{id}"));
    rec.server_created_at = synced.then(|| T0.to_owned());
    rec.server_updated_at = synced.then(|| T0.to_owned());
    T0.clone_into(&mut rec.local_created_at);
    T0.clone_into(&mut rec.local_updated_at);
    upsert_container(db, &rec).unwrap();
}

fn seed_intent(
    db: &mut NativeSqliteConnection,
    lane: LocalIntentLane,
    subject_id: &str,
    target_id: &str,
    source_id: Option<&str>,
    status: LocalIntentSyncStatus,
    hold: LocalIntentHold,
) {
    let intent_type = match lane {
        LocalIntentLane::ContainerMove => "container.move",
        LocalIntentLane::ContainerCreate => "container.create",
        LocalIntentLane::DocumentPlacement => "document.move",
    };
    upsert_local_intent(
        db,
        &LocalIntentRecord {
            id: format!("intent-{intent_type}-{subject_id}"),
            lane,
            intent_type: intent_type.to_owned(),
            subject_id: subject_id.to_owned(),
            local_id: None,
            target_container_id: target_id.to_owned(),
            source_container_id: source_id.map(str::to_owned),
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: status,
            hold,
            failure_code: None,
            last_error: None,
            last_attempted_at: None,
            created_at: T0.to_owned(),
            updated_at: T0.to_owned(),
        },
    )
    .unwrap();
}

fn seed_doc_in(db: &mut NativeSqliteConnection, doc_id: &str, container_id: &str) {
    let mut doc = sample_document();
    doc.local_id = format!("local-{doc_id}");
    doc.document_id = Some(doc_id.to_owned());
    T0.clone_into(&mut doc.updated_at);
    let _ = upsert_document(db, &doc).unwrap();
    replace_document_container_links(db, doc_id, &[container_id], T0).unwrap();
}

#[test]
fn quarantine_preserves_waiting_move_subtree_and_doc_links_when_destination_removed() {
    let mut db = open_db();
    seed_ctr(&mut db, "root", None, true);
    seed_ctr(&mut db, "dest", Some("root"), true);
    seed_ctr(&mut db, "dest-sub", Some("dest"), true);
    // `moved` was under `root`, locally moved into `dest-sub`, with a child and note.
    seed_ctr(&mut db, "moved", Some("dest-sub"), true);
    seed_ctr(&mut db, "moved-child", Some("moved"), true);
    seed_doc_in(&mut db, "doc-in-moved", "moved");
    seed_intent(
        &mut db,
        LocalIntentLane::ContainerMove,
        "moved",
        "dest-sub",
        Some("root"),
        LocalIntentSyncStatus::Pending,
        LocalIntentHold::None,
    );

    let mut removed = quarantine_containers_discovery(&mut db, &[("dest", T1)]).unwrap();
    removed.sort();
    assert_eq!(removed, vec!["dest".to_owned(), "dest-sub".to_owned()]);
    assert!(get_container(&mut db, "dest").unwrap().is_none());
    assert!(get_container(&mut db, "dest-sub").unwrap().is_none());
    assert!(get_container(&mut db, "moved").unwrap().is_some());
    assert!(get_container(&mut db, "moved-child").unwrap().is_some());
    assert!(get_container_tombstone(&mut db, "moved").unwrap().is_none());
    assert!(
        get_container_tombstone(&mut db, "moved-child")
            .unwrap()
            .is_none()
    );
    assert_eq!(
        list_document_container_links(&mut db, "doc-in-moved").unwrap(),
        vec!["moved".to_owned()]
    );
}

#[test]
fn quarantine_cascades_moves_entirely_inside_removed_subtree_and_explicit_roots() {
    let mut db = open_db();
    seed_ctr(&mut db, "root", None, true);
    seed_ctr(&mut db, "dest", Some("root"), true);
    // `d2` is shallower than `d1` so BFS visits `d2` before `d1`.
    seed_ctr(&mut db, "d2", Some("dest"), true);
    seed_ctr(&mut db, "mid", Some("dest"), true);
    seed_ctr(&mut db, "d1", Some("mid"), true);
    // `internal` moved from `d1` -> `d2` (both inside `dest`) MUST still quarantine.
    seed_ctr(&mut db, "internal", Some("d2"), true);
    seed_ctr(&mut db, "internal-child", Some("internal"), true);
    seed_intent(
        &mut db,
        LocalIntentLane::ContainerMove,
        "internal",
        "d2",
        Some("d1"),
        LocalIntentSyncStatus::Pending,
        LocalIntentHold::None,
    );
    // `external` moved from `root` -> `internal` MUST survive even though `internal` quarantines.
    seed_ctr(&mut db, "external", Some("internal"), true);
    seed_intent(
        &mut db,
        LocalIntentLane::ContainerMove,
        "external",
        "internal",
        Some("root"),
        LocalIntentSyncStatus::Unavailable,
        LocalIntentHold::None,
    );

    let mut removed = quarantine_containers_discovery(&mut db, &[("dest", T1)]).unwrap();
    removed.sort();
    assert_eq!(
        removed,
        vec!["d1", "d2", "dest", "internal", "internal-child", "mid"]
    );
    assert!(get_container(&mut db, "internal").unwrap().is_none());
    assert!(get_container(&mut db, "external").unwrap().is_some());

    // Explicit removal of `external` itself overrides move-origin preservation.
    let explicit = quarantine_containers_discovery_preserving(
        &mut db,
        &[("external", T1)],
        &StringSet::from(["external".to_owned()]),
    )
    .unwrap();
    assert_eq!(explicit.quarantined_ids, vec!["external".to_owned()]);
    assert!(get_container(&mut db, "external").unwrap().is_none());
}

#[test]
fn quarantine_distinguishes_offline_moved_creates_cancelled_moves_and_local_births() {
    let mut db = open_db();
    seed_ctr(&mut db, "root", None, true);
    seed_ctr(&mut db, "elsewhere", Some("root"), true);
    seed_ctr(&mut db, "dest", Some("root"), true);

    // Local create born directly inside `dest` (`source = None`) still quarantines.
    seed_ctr(&mut db, "born-in-dest", Some("dest"), false);
    seed_intent(
        &mut db,
        LocalIntentLane::ContainerCreate,
        "born-in-dest",
        "dest",
        None,
        LocalIntentSyncStatus::Pending,
        LocalIntentHold::None,
    );
    // Local create born in `root` and moved offline into `dest` (`source = Some("root")`) survives.
    seed_ctr(&mut db, "moved-create", Some("dest"), false);
    seed_intent(
        &mut db,
        LocalIntentLane::ContainerCreate,
        "moved-create",
        "dest",
        Some("root"),
        LocalIntentSyncStatus::Pending,
        LocalIntentHold::None,
    );
    // Cancelled move verified under `elsewhere` (while still parked under `dest`) survives even
    // if its original `source_container_id` was `dest`.
    seed_ctr(&mut db, "verified-elsewhere", Some("dest"), true);
    seed_intent(
        &mut db,
        LocalIntentLane::ContainerMove,
        "verified-elsewhere",
        "elsewhere",
        Some("dest"),
        LocalIntentSyncStatus::Blocked,
        LocalIntentHold::Held {
            kind: CANCELLED_HOLD_KIND.to_owned(),
            since: T0.to_owned(),
        },
    );

    let mut removed = quarantine_containers_discovery(&mut db, &[("dest", T1)]).unwrap();
    removed.sort();
    assert_eq!(removed, vec!["born-in-dest".to_owned(), "dest".to_owned()]);
    assert!(get_container(&mut db, "born-in-dest").unwrap().is_none());
    assert!(get_container(&mut db, "moved-create").unwrap().is_some());
    assert!(
        get_container(&mut db, "verified-elsewhere")
            .unwrap()
            .is_some()
    );
}
