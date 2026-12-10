#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;

use tearleads_client::repos::verified_manifests::{
    KEK_LEVEL_OBJECT_KIND, VerifiedAccessManifestBundle, delete_manifest_bundles_for_organization,
    drop_held_manifest_bundles_matching_digest, drop_manifest_bundles_by_hashes,
    list_object_manifest_bundles, list_org_kek_level_headers, list_recent_org_manifest_bundles,
    write_verified_manifest_bundles_with_cap,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn sample_manifest(
    hash: &str,
    kind: &str,
    obj_id: &str,
    epoch: i64,
    digest: &str,
) -> VerifiedAccessManifestBundle {
    VerifiedAccessManifestBundle {
        manifest_hash: hash.to_owned(),
        organization_id: "org-1".to_owned(),
        object_kind: kind.to_owned(),
        object_id: obj_id.to_owned(),
        epoch,
        bundle_json: format!(r#"{{"h":"{hash}"}}"#),
        bundle_digest: digest.to_owned(),
        verified_at: "2026-04-01T00:00:00Z".to_owned(),
    }
}

#[test]
fn verified_manifest_bundles_touch_first_kek_supersede_lru_and_cas_drop() {
    let mut db = open_db();
    let m1 = sample_manifest("mh-1", "document", "doc-1", 1, "dig-1");
    let m2 = sample_manifest("mh-2", "document", "doc-2", 1, "dig-2");
    write_verified_manifest_bundles_with_cap(
        &mut db,
        std::slice::from_ref(&m1),
        "2026-04-01T00:00:01Z",
        2,
    )
    .unwrap();
    write_verified_manifest_bundles_with_cap(&mut db, &[m2], "2026-04-01T00:00:02Z", 2).unwrap();

    // Touch m1 with identical digest -> bumps verified_at to T00:00:03 so m2 becomes LRU.
    let mut m1_touch = m1;
    m1_touch.bundle_json = r#"{"ignored_on_touch":true}"#.to_owned();
    write_verified_manifest_bundles_with_cap(&mut db, &[m1_touch], "2026-04-01T00:00:03Z", 2)
        .unwrap();
    let stored_m1 =
        &list_object_manifest_bundles(&mut db, "org-1", "document", "doc-1", 10).unwrap()[0];
    assert_eq!(stored_m1.bundle_json, r#"{"h":"mh-1"}"#);
    assert_eq!(stored_m1.verified_at, "2026-04-01T00:00:03Z");

    // Inserting m3 with cap=2 evicts m2 (LRU), retaining m1 and m3.
    let m3 = sample_manifest("mh-3", "document", "doc-3", 2, "dig-3");
    write_verified_manifest_bundles_with_cap(&mut db, &[m3], "2026-04-01T00:00:04Z", 2).unwrap();
    let recent =
        list_recent_org_manifest_bundles(&mut db, "org-1", &BTreeSet::new(), 10, 0).unwrap();
    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0].manifest_hash, "mh-3");
    assert_eq!(recent[1].manifest_hash, "mh-1");

    // Equal-epoch KEK-level bundles in one batch keep the last one seen (even with smaller hash).
    let k1 = sample_manifest("kek-1", KEK_LEVEL_OBJECT_KIND, "ctr-1", 1, "kd-1");
    let kz = sample_manifest("kek-z", KEK_LEVEL_OBJECT_KIND, "ctr-1", 2, "kd-z");
    let ka = sample_manifest("kek-a", KEK_LEVEL_OBJECT_KIND, "ctr-1", 2, "kd-a");
    write_verified_manifest_bundles_with_cap(&mut db, &[k1], "2026-04-01T00:00:05Z", 10).unwrap();
    write_verified_manifest_bundles_with_cap(&mut db, &[kz, ka], "2026-04-01T00:00:06Z", 10)
        .unwrap();
    let keks = list_org_kek_level_headers(&mut db, "org-1").unwrap();
    assert_eq!(keks.len(), 1);
    assert_eq!(keks[0].manifest_hash, "kek-a");

    // Large exclude_hashes (>400 entries) uses paginated Rust filtering safely under SQLite bind cap.
    let mut big_excludes: BTreeSet<String> = (0..450).map(|i| format!("excl-{i}")).collect();
    big_excludes.insert("mh-3".to_owned());
    let filtered =
        list_recent_org_manifest_bundles(&mut db, "org-1", &big_excludes, 10, 0).unwrap();
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].manifest_hash, "mh-1");

    // CAS drop only deletes on matching digest.
    assert_eq!(
        drop_held_manifest_bundles_matching_digest(
            &mut db,
            &[("mh-1".to_owned(), "wrong-dig".to_owned())],
        )
        .unwrap(),
        0
    );
    assert_eq!(
        drop_held_manifest_bundles_matching_digest(
            &mut db,
            &[("mh-1".to_owned(), "dig-1".to_owned())],
        )
        .unwrap(),
        1
    );
    assert_eq!(
        drop_manifest_bundles_by_hashes(&mut db, &["mh-3".to_owned()]).unwrap(),
        1
    );
    assert_eq!(
        delete_manifest_bundles_for_organization(&mut db, "org-1").unwrap(),
        1
    );
}
