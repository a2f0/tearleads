#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_core::canonical::StringSet;

use super::{iso_timestamp_is_strictly_newer, parse_iso8601_utc_nanos};
use crate::editing::container_move::{cancel_container_move, move_container};
use crate::editing::document_relink::{RelinkDocumentInput, relink_document};
use crate::sync::crawl::containers::{
    RootMembershipSweepEvent, RootMembershipSweepPhase, crawl_container_document_lane,
    crawl_container_parent_lane, transition_root_membership_sweep,
};
use crate::sync::tests::sync_root_membership_tests::{
    T0, T1, T2, assert_ctr_lvl, assert_doc_lvl, crawl_root, full_item, ids_item, open_test_db,
    paired_resp, save_root_wm, seed_ctr, seed_doc,
};
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{TestRng, read_document_head};

#[test]
fn parse_iso8601_validates_calendar_leap_days_signs_and_fractions() {
    assert!(parse_iso8601_utc_nanos("2024-02-29T23:59:59.123456789123Z").is_some());
    assert_eq!(parse_iso8601_utc_nanos("2026-02-29T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-02-31T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-04-31T00:00:00Z"), None);
    assert_eq!(parse_iso8601_utc_nanos("2026-04-01T+1:00:00Z"), None);
    assert_eq!(
        parse_iso8601_utc_nanos("2026-04-01T02:00:01+02:00"),
        parse_iso8601_utc_nanos("2026-04-01T00:00:01.000Z")
    );
    assert!(!iso_timestamp_is_strictly_newer(
        "2026-04-01T00:00:01.000Z",
        "2026-04-01T02:00:01+02:00"
    ));
    assert!(iso_timestamp_is_strictly_newer(
        "2026-04-01T00:00:01.001Z",
        "2026-04-01T00:00:01Z"
    ));
    assert!(iso_timestamp_is_strictly_newer("not-iso-b", "not-iso-a"));
}

#[test]
fn sweep_state_machine_rejects_complete_from_fallback_needed_or_failed() {
    use RootMembershipSweepEvent::Complete;
    use RootMembershipSweepPhase::{Completed, Failed, FallbackNeeded, FallbackRunning};
    assert_eq!(
        transition_root_membership_sweep(FallbackNeeded, Complete),
        FallbackNeeded
    );
    assert_eq!(transition_root_membership_sweep(Failed, Complete), Failed);
    assert_eq!(
        transition_root_membership_sweep(FallbackRunning, Complete),
        Completed
    );
}

#[test]
fn document_lane_unlink_tombstone_recomputes_multi_linked_access() {
    let (_dir, mut db, clock) = open_test_db("root-membership-unlink", 0x55);
    seed_ctr(&mut db, "c-write", None, "write", true, None);
    seed_ctr(&mut db, "c-read", None, "read", true, None);
    seed_doc(&mut db, "documents", "loc-shared", "srv-shared", "write");
    replace_document_container_links(&mut db, "srv-shared", &["c-write", "c-read"], T0).unwrap();
    let unlink_page = json!({
        "results": [{
            "laneId": "docs:c-write",
            "page": { "items": [], "tombstones": [{ "containerId": "c-write", "documentId": "srv-shared", "updatedAt": T2 }], "hasMore": false, "nextWatermark": Value::Null }
        }]
    });
    let mut http_unlink = ScriptedHttp::new(vec![json_resp(200, &unlink_page)]);
    let mut client_unlink = authed_client(&mut http_unlink, &clock);
    let _ = crawl_container_document_lane(
        &mut db,
        &mut TestRng(7),
        &mut client_unlink,
        "c-write",
        "documents",
        None,
        T2,
    )
    .unwrap();
    // The page is unsigned, so the right stays until the head leaves the folder out.
    assert_doc_lvl(&mut db, "documents", "loc-shared", "write");
    read_document_head(&mut db, "documents", "srv-shared", 2, &["c-read"]);
    assert_doc_lvl(&mut db, "documents", "loc-shared", "read");
}

#[test]
fn remote_move_updates_unsynced_move_source_and_cancel_restores_remote_parent() {
    let (_dir, mut db, clock) = open_test_db("root-membership-remote-move-cancel", 0x5d);

    seed_ctr(&mut db, "parent-a", None, "admin", true, None);
    seed_ctr(&mut db, "parent-b", None, "write", true, None);
    seed_ctr(&mut db, "parent-z", None, "read", true, None);
    seed_ctr(&mut db, "moving-f", Some("parent-a"), "admin", false, None);
    seed_ctr(&mut db, "grand-g", Some("moving-f"), "admin", false, None);
    let mut rng = TestRng(0x5d);
    let moved = move_container(&mut db, &mut rng, "moving-f", "parent-b", T0).unwrap();
    assert!(moved.moved && moved.intent_enqueued);

    // Another device moved `moving-f` from `parent-a` to `parent-z` (`read`).
    let mut moved_item = full_item("moving-f", "read", None);
    moved_item["parentId"] = json!("parent-z");
    let parent_z_page = json!({
        "results": [{
            "laneId": "parent:parent-z",
            "page": {
                "items": [moved_item],
                "tombstones": [],
                "hasMore": false,
                "nextWatermark": { "id": "moving-f", "updatedAt": T1 }
            }
        }]
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &parent_z_page)]);
    let mut client = authed_client(&mut http, &clock);
    let _ = crawl_container_parent_lane(&mut db, &mut client, Some("parent-z"), "r1", T1).unwrap();

    // Optimistic local move target stays `parent-b`, while `source_container_id`
    // tracks server truth `parent-z` and derived access reflects `parent-z`.
    assert_eq!(
        get_container(&mut db, "moving-f")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("parent-b")
    );
    assert_eq!(
        get_local_intent(&mut db, LocalIntentLane::ContainerMove, "moving-f")
            .unwrap()
            .unwrap()
            .source_container_id
            .as_deref(),
        Some("parent-z")
    );
    assert_ctr_lvl(&mut db, "moving-f", "read");
    assert_ctr_lvl(&mut db, "grand-g", "read");

    // Cancelling the local move restores server truth `parent-z`, not stale `parent-a`.
    let cancelled = cancel_container_move(&mut db, &mut rng, "moving-f", T2).unwrap();
    assert!(cancelled.cancelled);
    assert_eq!(cancelled.restored_parent_id.as_deref(), Some("parent-z"));
    assert_eq!(
        get_container(&mut db, "moving-f")
            .unwrap()
            .unwrap()
            .parent_id
            .as_deref(),
        Some("parent-z")
    );
    assert_ctr_lvl(&mut db, "grand-g", "read");
}

#[test]
fn pending_document_placement_derives_access_from_server_links() {
    let (_dir, mut db, clock) = open_test_db("root-membership-doc-relink-access", 0x5e);

    seed_ctr(&mut db, "ctr-a", None, "write", true, None);
    seed_ctr(&mut db, "ctr-b", None, "write", true, None);
    seed_ctr(&mut db, "ctr-admin", None, "write", true, None);
    seed_doc(&mut db, "documents", "loc-1", "srv-1", "write");
    replace_document_container_links(&mut db, "srv-1", &["ctr-a"], T0).unwrap();
    save_root_wm(&mut db, "ctr-admin", T0);

    let mut rng = TestRng(0x5e);
    let do_relink = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                     rng: &mut TestRng,
                     target: Option<&str>,
                     source: Option<&str>,
                     adds: &[String],
                     ts: &str| {
        relink_document(
            db,
            rng,
            &RelinkDocumentInput {
                local_id: Some("loc-1"),
                document_id: Some("srv-1"),
                target_container_id: target,
                source_container_id: source,
                add_container_ids: adds,
                remove_container_ids: &[],
                replace_linked_containers: false,
                now_iso: ts,
            },
        )
        .unwrap()
    };
    let sweep_lvls = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                      a: &str,
                      b: &str,
                      adm: &str,
                      rev: &str,
                      ts: &str| {
        let resp = paired_resp(
            &[
                ids_item("ctr-a", a),
                ids_item("ctr-b", b),
                ids_item("ctr-admin", adm),
            ],
            false,
            &Value::Null,
        );
        let mut http = ScriptedHttp::new(vec![json_resp(200, &resp)]);
        let _ = crawl_root(db, &mut http, &clock, rev, ts);
    };

    // 1. Queue move A(write) -> B(write); target B downgrading to `read` keeps doc `write`.
    let moved = do_relink(&mut db, &mut rng, Some("ctr-b"), Some("ctr-a"), &[], T0);
    assert!(moved.changed && moved.intent_enqueued);
    sweep_lvls(&mut db, "write", "read", "write", "r1", T1);
    assert_ctr_lvl(&mut db, "ctr-b", "read");
    assert_doc_lvl(&mut db, "documents", "loc-1", "write");

    // 2. Source A downgrading to `read` while move is pending downgrades doc to `read`.
    sweep_lvls(&mut db, "read", "read", "write", "r2", T2);
    assert_ctr_lvl(&mut db, "ctr-a", "read");
    assert_doc_lvl(&mut db, "documents", "loc-1", "read");

    // 3. Restore A to `write`, cancel move back to A, then queue an optimistic link
    // into `ctr-admin` and promote `ctr-admin` to `admin`: MUST NOT over-promote doc.
    sweep_lvls(
        &mut db,
        "write",
        "read",
        "write",
        "r3",
        "2026-04-01T00:03:00.000Z",
    );
    assert_doc_lvl(&mut db, "documents", "loc-1", "write");
    let back = do_relink(
        &mut db,
        &mut rng,
        Some("ctr-a"),
        Some("ctr-b"),
        &[],
        "2026-04-01T00:03:01.000Z",
    );
    assert!(back.changed && back.intent_enqueued);

    let linked_admin = do_relink(
        &mut db,
        &mut rng,
        None,
        None,
        &["ctr-admin".to_owned()],
        "2026-04-01T00:03:02.000Z",
    );
    assert!(linked_admin.changed && linked_admin.intent_enqueued);
    sweep_lvls(
        &mut db,
        "write",
        "write",
        "admin",
        "r4",
        "2026-04-01T00:04:00.000Z",
    );
    assert_ctr_lvl(&mut db, "ctr-admin", "admin");
    assert_doc_lvl(&mut db, "documents", "loc-1", "write");
}

#[test]
fn pending_replace_placement_preserves_server_links_across_trash_keep_and_chains() {
    let (_dir, mut db, clock) = open_test_db("root-membership-doc-replace-access", 0x5f);
    for cid in ["ctr-a", "ctr-b", "ctr-trash"] {
        seed_ctr(&mut db, cid, None, "write", true, None);
    }
    for (loc, srv, links) in [
        ("loc-multi", "srv-multi", &["ctr-a", "ctr-b"][..]),
        ("loc-keep", "srv-keep", &["ctr-a", "ctr-b"][..]),
        ("loc-chain", "srv-chain", &["ctr-a"][..]),
        ("loc-nosrc", "srv-nosrc", &["ctr-a"][..]),
    ] {
        seed_doc(&mut db, "documents", loc, srv, "write");
        replace_document_container_links(&mut db, srv, links, T0).unwrap();
    }
    save_root_wm(&mut db, "ctr-trash", T0);

    let mut rng = TestRng(0x5f);
    let mut relink =
        |loc: &str, srv: &str, target: &str, source: Option<&str>, replace: bool, ts: &str| {
            let out = relink_document(
                &mut db,
                &mut rng,
                &RelinkDocumentInput {
                    local_id: Some(loc),
                    document_id: Some(srv),
                    target_container_id: Some(target),
                    source_container_id: source,
                    add_container_ids: &[],
                    remove_container_ids: &[],
                    replace_linked_containers: replace,
                    now_iso: ts,
                },
            )
            .unwrap();
            assert!(out.intent_enqueued);
        };
    // 1. Multi-linked {A, B} -> Trash (replace, no source).
    relink("loc-multi", "srv-multi", "ctr-trash", None, true, T0);
    // 2. Multi-linked {A, B} -> keep A only (replace, no source).
    relink("loc-keep", "srv-keep", "ctr-a", None, true, T0);
    // 3. Chained move A -> B, then Trash from B (replace, source = B).
    relink("loc-chain", "srv-chain", "ctr-b", Some("ctr-a"), false, T0);
    relink(
        "loc-chain",
        "srv-chain",
        "ctr-trash",
        Some("ctr-b"),
        true,
        T1,
    );
    // 4. Single-linked A -> Trash (replace, no source).
    relink("loc-nosrc", "srv-nosrc", "ctr-trash", None, true, T0);

    let sweep = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                 a: &str,
                 b: &str,
                 rev: &str,
                 ts: &str| {
        let resp = paired_resp(
            &[
                ids_item("ctr-a", a),
                ids_item("ctr-b", b),
                ids_item("ctr-trash", "write"),
            ],
            false,
            &Value::Null,
        );
        let mut http = ScriptedHttp::new(vec![json_resp(200, &resp)]);
        let _ = crawl_root(db, &mut http, &clock, rev, ts);
    };

    // Promote B to `admin` and downgrade A to `read`:
    // - `loc-multi` & `loc-keep` have server links {A(read), B(admin)} -> `admin`.
    // - `loc-chain` & `loc-nosrc` have server link {A(read)} only -> `read` (B MUST NOT over-promote!).
    sweep(&mut db, "read", "admin", "r1", T1);
    assert_doc_lvl(&mut db, "documents", "loc-multi", "admin");
    assert_doc_lvl(&mut db, "documents", "loc-keep", "admin");
    assert_doc_lvl(&mut db, "documents", "loc-chain", "read");
    assert_doc_lvl(&mut db, "documents", "loc-nosrc", "read");

    // Downgrade B to `read` while A stays `read`: all 4 downgrade to `read`.
    sweep(&mut db, "read", "read", "r2", T2);
    for loc in ["loc-multi", "loc-keep", "loc-chain", "loc-nosrc"] {
        assert_doc_lvl(&mut db, "documents", loc, "read");
    }

    // Upgrade kept A to `write` while B stays `read`: `loc-keep` upgrades via `Keep(A)`.
    sweep(&mut db, "write", "read", "r3", "2026-04-01T00:03:00.000Z");
    assert_doc_lvl(&mut db, "documents", "loc-keep", "write");
    assert_doc_lvl(&mut db, "documents", "loc-multi", "write");
}

#[test]
fn rehydration_clears_dormant_metadata_for_revoked_create() {
    use tearleads_client::repos::container_reconcile::list_dormant_container_metadata_by_org;
    use tearleads_client::repos::container_restorations::list_owed_container_restorations;

    use crate::sync::crawl::container_restorations::containers_fence::listed_container;
    use crate::sync::crawl::container_restorations::containers_restore::show_restored_container;

    use crate::sync::mutations::create_adoption::tests::{
        crawl_parent_page_once, seed_local_pending_create,
    };

    let (_dir, mut db, clock) = open_test_db("rehydrate-clears-dormant", 0x60);
    seed_ctr(&mut db, "root-1", None, "admin", true, None);
    seed_local_pending_create(&mut db, "revoked-f", "root-1", "ic-rev", T0);
    seed_doc(
        &mut db,
        "container-metadata",
        "revoked-f",
        "meta-rev",
        "admin",
    );

    let crawl_tomb = |db: &mut tearleads_sqlite::NativeSqliteConnection,
                      id: &str,
                      reason: &str,
                      rev: &str,
                      ts: &str| {
        crawl_parent_page_once(
            db,
            &clock,
            "root-1",
            &json!([]),
            &json!([{ "containerId": id, "parentId": "root-1", "reason": reason, "updatedAt": ts }]),
            rev,
            ts,
        );
    };
    crawl_tomb(&mut db, "revoked-f", "access_revoked", "r1", T1);
    assert_eq!(
        list_dormant_container_metadata_by_org(&mut db, "org-1")
            .unwrap()
            .into_iter()
            .map(|r| r.container_id)
            .collect::<Vec<_>>(),
        vec!["revoked-f"]
    );

    let mut live = full_item("revoked-f", "admin", None);
    live["parentId"] = json!("root-1");
    live["updatedAt"] = json!(T2);
    crawl_parent_page_once(
        &mut db,
        &clock,
        "root-1",
        &json!([live]),
        &json!([]),
        "r2",
        T2,
    );
    let dormant = list_dormant_container_metadata_by_org(&mut db, "org-1").unwrap();
    assert_eq!(dormant.len(), 1, "a listing alone shows no removed folder");
    let owed = list_owed_container_restorations(&mut db).unwrap().remove(0);
    let shown = show_restored_container(
        &mut db,
        &owed,
        &listed_container(&owed).unwrap(),
        &StringSet::new(),
        "r2",
        T2,
        &mut crate::sync::containers::ParentLaneCrawlOutcome::default(),
    );
    assert!(shown.unwrap());
    assert_eq!(
        list_dormant_container_metadata_by_org(&mut db, "org-1").unwrap(),
        Vec::new()
    );

    // Access-revoked then deleted on an unedited seed must also clear the dormant marker.
    seed_local_pending_create(&mut db, "rev-then-del", "root-1", "ic-rtd", T0);
    seed_doc(
        &mut db,
        "container-metadata",
        "rev-then-del",
        "meta-rtd",
        "admin",
    );
    crawl_tomb(&mut db, "rev-then-del", "access_revoked", "r3", T1);
    assert_eq!(
        list_dormant_container_metadata_by_org(&mut db, "org-1")
            .unwrap()
            .len(),
        1
    );
    crawl_tomb(&mut db, "rev-then-del", "deleted", "r4", T2);
    assert_eq!(
        list_dormant_container_metadata_by_org(&mut db, "org-1").unwrap(),
        Vec::new()
    );
}
