#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::StringSet;
use tearleads_client::repos::container_access::{
    RootAccessReconcileOutcome, normalize_effective_access_level,
    propagate_container_effective_access_change, reconcile_root_membership_and_effective_access,
};
use tearleads_client::repos::containers::{
    ContainerRecord, delete_containers_cascade, get_container, get_container_tombstone,
    quarantine_containers_discovery, quarantine_containers_discovery_preserving, upsert_container,
};
use tearleads_client::repos::documents::{
    get_document, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::watermarks::{
    ContainerSyncLane, ContainerSyncWatermark, get_container_sync_watermark,
    get_document_lane_revalidation, save_container_sync_watermark,
};

#[path = "repo_container_access_listed_tests.rs"]
mod listed;

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::{open_migrated_db as open_db, sample_container};
use crate::repo_docs_tests::sample_document;

const T0: &str = "2026-04-01T00:00:00.000Z";
const T1: &str = "2026-04-01T00:01:00.000Z";
const T2: &str = "2026-04-01T00:02:00.000Z";

fn upsert_ctr(db: &mut NativeSqliteConnection, mut rec: ContainerRecord) {
    T0.clone_into(&mut rec.local_created_at);
    T0.clone_into(&mut rec.local_updated_at);
    upsert_container(db, &rec).unwrap();
}

fn base_ctr(id: &str, parent: Option<&str>, level: &str, root_member: bool) -> ContainerRecord {
    let mut rec = sample_container(id, parent, level, root_member);
    rec.server_created_at = Some(T0.to_owned());
    rec.server_updated_at = Some(T0.to_owned());
    rec
}

fn seed_synced(
    db: &mut NativeSqliteConnection,
    id: &str,
    parent: Option<&str>,
    level: &str,
    root_member: bool,
) {
    upsert_ctr(db, base_ctr(id, parent, level, root_member));
}

fn seed_doc(
    db: &mut NativeSqliteConnection,
    kind: &str,
    local_id: &str,
    sid: Option<&str>,
    lvl: &str,
) {
    let mut doc = sample_document();
    kind.clone_into(&mut doc.app_kind);
    local_id.clone_into(&mut doc.local_id);
    doc.document_id = sid.map(str::to_owned);
    lvl.clone_into(&mut doc.effective_access_level);
    T0.clone_into(&mut doc.updated_at);
    let _ = upsert_document(db, &doc).unwrap();
}

fn reconcile(
    db: &mut NativeSqliteConnection,
    entries: &[(&str, &str)],
    paused: &StringSet,
    rev: &str,
    ts: &str,
) -> RootAccessReconcileOutcome {
    let obs: tearleads_client::ports::StringMap<String> = entries
        .iter()
        .map(|&(k, v)| (k.to_owned(), v.to_owned()))
        .collect();
    reconcile_root_membership_and_effective_access(db, &obs, paused, rev, ts).unwrap()
}

fn ctr_lvl(db: &mut NativeSqliteConnection, id: &str) -> String {
    get_container(db, id)
        .unwrap()
        .unwrap()
        .effective_access_level
}

fn doc_lvl(db: &mut NativeSqliteConnection, kind: &str, local_id: &str) -> String {
    get_document(db, kind, local_id)
        .unwrap()
        .unwrap()
        .effective_access_level
}

fn seed_sample_hierarchy(db: &mut NativeSqliteConnection) {
    seed_synced(db, "root-f", None, "read", true);
    seed_synced(db, "sub-g", Some("root-f"), "read", false);
    seed_synced(db, "grand-h", Some("sub-g"), "read", false);
    seed_synced(db, "sub-direct", Some("root-f"), "write", true);
    seed_synced(db, "orphan-shared", Some("unheld-parent"), "read", true);
    seed_synced(db, "orphan-child", Some("orphan-shared"), "read", false);
    for id in [
        "root-f",
        "sub-g",
        "grand-h",
        "sub-direct",
        "orphan-shared",
        "orphan-child",
    ] {
        let lvl = ctr_lvl(db, id);
        seed_doc(
            db,
            "container-metadata",
            id,
            Some(&format!("meta-{id}")),
            &lvl,
        );
    }
    seed_doc(db, "documents", "loc-n", Some("srv-n"), "read");
    replace_document_container_links(db, "srv-n", &["grand-h"], T0).unwrap();
    seed_doc(db, "documents", "loc-direct", Some("srv-direct"), "write");
    replace_document_container_links(db, "srv-direct", &["sub-direct"], T0).unwrap();
    seed_doc(db, "documents", "loc-orphan", Some("srv-orphan"), "read");
    replace_document_container_links(db, "srv-orphan", &["orphan-child"], T0).unwrap();
}

#[test]
fn root_reconcile_propagates_upgrades_and_skips_quiet_noop() {
    let mut db = open_db();
    seed_sample_hierarchy(&mut db);
    let none = StringSet::new();
    let obs = &[
        ("root-f", "write"),
        ("sub-direct", "write"),
        ("orphan-shared", "admin"),
    ];
    let out = reconcile(&mut db, obs, &none, "rev-1", T1);
    assert!(out.any_changed());
    for (id, exp) in [
        ("root-f", "write"),
        ("sub-g", "write"),
        ("grand-h", "write"),
        ("sub-direct", "write"),
        ("orphan-shared", "admin"),
        ("orphan-child", "admin"),
    ] {
        assert_eq!(ctr_lvl(&mut db, id), exp);
    }
    assert_eq!(doc_lvl(&mut db, "documents", "loc-n"), "write");
    assert_eq!(doc_lvl(&mut db, "documents", "loc-orphan"), "admin");
    assert_eq!(doc_lvl(&mut db, "container-metadata", "grand-h"), "write");
    assert_eq!(
        doc_lvl(&mut db, "container-metadata", "orphan-child"),
        "admin"
    );

    // Quiet repeat performs zero writes (local_updated_at untouched).
    assert!(!reconcile(&mut db, obs, &none, "rev-2", T2).any_changed());
    assert_eq!(
        get_container(&mut db, "root-f")
            .unwrap()
            .unwrap()
            .local_updated_at,
        T1
    );
}

#[test]
fn root_reconcile_propagates_downgrades_and_direct_grant_removal() {
    let mut db = open_db();
    seed_sample_hierarchy(&mut db);
    let none = StringSet::new();
    let _ = reconcile(
        &mut db,
        &[
            ("root-f", "write"),
            ("sub-direct", "write"),
            ("orphan-shared", "admin"),
        ],
        &none,
        "rev-1",
        T1,
    );

    // Downgrade root-f -> read while sub-direct keeps direct write grant.
    let _ = reconcile(
        &mut db,
        &[
            ("root-f", "read"),
            ("sub-direct", "write"),
            ("orphan-shared", "admin"),
        ],
        &none,
        "rev-2",
        T2,
    );
    assert_eq!(ctr_lvl(&mut db, "root-f"), "read");
    assert_eq!(ctr_lvl(&mut db, "grand-h"), "read");
    assert_eq!(doc_lvl(&mut db, "documents", "loc-n"), "read");
    assert_eq!(ctr_lvl(&mut db, "sub-direct"), "write");
    assert!(
        get_container(&mut db, "sub-direct")
            .unwrap()
            .unwrap()
            .root_lane_member
    );
    assert_eq!(doc_lvl(&mut db, "documents", "loc-direct"), "write");

    // Revoking sub-direct's direct grant clears root_lane_member and inherits parent "read".
    let out = reconcile(
        &mut db,
        &[("root-f", "read"), ("orphan-shared", "admin")],
        &none,
        "rev-3",
        T2,
    );
    assert!(
        out.root_member_changed_ids
            .contains(&"sub-direct".to_owned())
    );
    assert_eq!(ctr_lvl(&mut db, "sub-direct"), "read");
    assert!(
        !get_container(&mut db, "sub-direct")
            .unwrap()
            .unwrap()
            .root_lane_member
    );
    assert_eq!(doc_lvl(&mut db, "documents", "loc-direct"), "read");
}

#[test]
fn multi_linked_document_takes_max_and_recomputes_on_quarantine_and_delete() {
    let mut db = open_db();
    seed_synced(&mut db, "c-read", None, "read", true);
    seed_synced(&mut db, "c-write", None, "write", true);
    seed_synced(&mut db, "c-admin", None, "admin", true);
    seed_doc(
        &mut db,
        "documents",
        "loc-multi",
        Some("srv-multi"),
        "admin",
    );
    replace_document_container_links(&mut db, "srv-multi", &["c-read", "c-write", "c-admin"], T0)
        .unwrap();

    let _ = quarantine_containers_discovery(&mut db, &[("c-admin", T1)]).unwrap();
    assert_eq!(doc_lvl(&mut db, "documents", "loc-multi"), "write");

    delete_containers_cascade(&mut db, &["c-write"]).unwrap();
    assert_eq!(doc_lvl(&mut db, "documents", "loc-multi"), "read");

    let _ = quarantine_containers_discovery(&mut db, &[("c-read", T2)]).unwrap();
    assert_eq!(doc_lvl(&mut db, "documents", "loc-multi"), "read");
}

#[test]
fn roster_profiles_admin_promotion_resets_watermark_and_records_revalidation() {
    let mut db = open_db();
    let org_id = "00000000-0000-4000-8000-000000000001";
    let roster_slot = "sys_v1_JD38_d_o8HZoET2G7K6ga0Xop6qjTqT0h1w4fb2RK4c";
    let mut root = base_ctr("org-root", None, "read", true);
    org_id.clone_into(&mut root.organization_id);
    upsert_ctr(&mut db, root);
    let mut roster = base_ctr("roster-ctr", Some("org-root"), "read", false);
    org_id.clone_into(&mut roster.organization_id);
    roster.system_slot = Some(roster_slot.to_owned());
    upsert_ctr(&mut db, roster);
    let _ = save_container_sync_watermark(
        &mut db,
        &ContainerSyncLane::Documents("roster-ctr".to_owned()),
        &ContainerSyncWatermark {
            watermark_updated_at: T0.to_owned(),
            watermark_id: "doc-0".to_owned(),
            updated_at: T0.to_owned(),
        },
        Some(T0),
    )
    .unwrap();

    let none = StringSet::new();
    let out_w = reconcile(&mut db, &[("org-root", "write")], &none, "rev-w", T1);
    assert_eq!(
        out_w.roster_profile_admin_promoted_ids,
        Vec::<String>::new()
    );
    assert!(
        get_container_sync_watermark(
            &mut db,
            &ContainerSyncLane::Documents("roster-ctr".to_owned())
        )
        .unwrap()
        .is_some()
    );

    let out_a = reconcile(&mut db, &[("org-root", "admin")], &none, "rev-a", T2);
    assert_eq!(
        out_a.roster_profile_admin_promoted_ids,
        vec!["roster-ctr".to_owned()]
    );
    assert!(
        get_container_sync_watermark(
            &mut db,
            &ContainerSyncLane::Documents("roster-ctr".to_owned())
        )
        .unwrap()
        .is_none()
    );
    assert_eq!(
        get_document_lane_revalidation(&mut db, "roster-ctr")
            .unwrap()
            .unwrap()
            .revision,
        "rev-a"
    );
}

#[test]
fn skips_paused_orgs_local_only_rows_and_handles_cycles() {
    let mut db = open_db();
    let mut paused_root = base_ctr("paused-root", None, "read", true);
    "org-paused".clone_into(&mut paused_root.organization_id);
    upsert_ctr(&mut db, paused_root);
    let mut local_only = base_ctr("local-only-ctr", None, "admin", false);
    local_only.metadata_document_id = None;
    local_only.server_created_at = None;
    local_only.server_updated_at = None;
    upsert_ctr(&mut db, local_only);
    seed_doc(&mut db, "documents", "loc-unsynced", None, "admin");
    replace_document_container_links(&mut db, "loc-unsynced", &["paused-root"], T0).unwrap();
    seed_synced(&mut db, "cyc-a", Some("cyc-b"), "read", false);
    seed_synced(&mut db, "cyc-b", Some("cyc-a"), "read", false);

    let paused = StringSet::from(["org-paused".to_owned()]);
    assert!(!reconcile(&mut db, &[("paused-root", "admin")], &paused, "rev-1", T1).any_changed());
    assert_eq!(ctr_lvl(&mut db, "paused-root"), "read");
    assert_eq!(ctr_lvl(&mut db, "local-only-ctr"), "admin");
    assert_eq!(doc_lvl(&mut db, "documents", "loc-unsynced"), "admin");
    assert_eq!(normalize_effective_access_level("bogus"), "read");
}

#[test]
fn incremental_propagation_respects_root_lane_members() {
    let mut db = open_db();
    seed_synced(&mut db, "p-root", None, "admin", true);
    seed_synced(&mut db, "p-child", Some("p-root"), "read", false);
    seed_synced(&mut db, "p-direct", Some("p-root"), "write", true);
    let prop_up = propagate_container_effective_access_change(
        &mut db,
        &[("p-root", "read")],
        &StringSet::new(),
        "rev-up",
        T1,
    )
    .unwrap();
    assert_eq!(ctr_lvl(&mut db, "p-child"), "admin");
    assert_eq!(ctr_lvl(&mut db, "p-direct"), "admin");
    assert!(
        prop_up
            .updated_container_ids
            .contains(&"p-child".to_owned())
    );
    assert!(
        prop_up
            .updated_container_ids
            .contains(&"p-direct".to_owned())
    );

    seed_synced(&mut db, "p-root", None, "read", true);
    let _ = propagate_container_effective_access_change(
        &mut db,
        &[("p-root", "admin")],
        &StringSet::new(),
        "rev-dn",
        T2,
    )
    .unwrap();
    assert_eq!(ctr_lvl(&mut db, "p-child"), "read");
    assert_eq!(ctr_lvl(&mut db, "p-direct"), "admin");
}

#[test]
fn quarantine_preserves_live_preserved_ids_while_fencing_unpreserved_descendants() {
    let mut db = open_db();
    seed_synced(&mut db, "p", None, "read", true);
    seed_synced(&mut db, "inherited", Some("p"), "read", false);
    seed_synced(&mut db, "sticky-root", Some("p"), "write", true);
    seed_synced(&mut db, "live-promoted", Some("p"), "read", false);
    seed_synced(
        &mut db,
        "live-promoted-child",
        Some("live-promoted"),
        "read",
        false,
    );

    seed_doc(
        &mut db,
        "documents",
        "loc-shared",
        Some("srv-shared"),
        "write",
    );
    replace_document_container_links(&mut db, "srv-shared", &["sticky-root", "live-promoted"], T0)
        .unwrap();

    let preserved = StringSet::from(["live-promoted".to_owned()]);
    let q = quarantine_containers_discovery_preserving(&mut db, &[("p", T1)], &preserved).unwrap();
    let mut removed = q.quarantined_ids;
    removed.sort();
    assert_eq!(q.updated_document_count, 1);
    assert_eq!(
        get_document(&mut db, "documents", "loc-shared")
            .unwrap()
            .unwrap()
            .effective_access_level,
        "read"
    );
    assert_eq!(
        removed,
        vec![
            "inherited".to_owned(),
            "p".to_owned(),
            "sticky-root".to_owned()
        ]
    );
    assert!(get_container(&mut db, "p").unwrap().is_none());
    assert!(get_container(&mut db, "inherited").unwrap().is_none());
    assert!(get_container(&mut db, "sticky-root").unwrap().is_none());
    assert!(get_container(&mut db, "live-promoted").unwrap().is_some());
    assert!(
        get_container(&mut db, "live-promoted-child")
            .unwrap()
            .is_some()
    );
    assert!(
        get_container_tombstone(&mut db, "live-promoted")
            .unwrap()
            .is_none()
    );
    // An explicit tombstone overrides `preserved_ids` so explicit revocations still fence.
    let mut removed_explicit =
        quarantine_containers_discovery_preserving(&mut db, &[("live-promoted", T2)], &preserved)
            .unwrap()
            .quarantined_ids;
    removed_explicit.sort();
    assert_eq!(
        removed_explicit,
        vec!["live-promoted".to_owned(), "live-promoted-child".to_owned(),]
    );
}
