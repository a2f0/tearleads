#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::SqlValue;
use tearleads_client::repos::container_roles::{
    SignedContainerIdentity, confirm_container_identity,
};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, delete_document_verified_attribution,
    delete_local_uncommitted_attribution, list_document_verified_attribution,
    record_document_verified_attribution, replace_document_verified_attribution,
};
use tearleads_client::repos::documents::delete_document_local_records;
use tearleads_client::repos::verdicts::{
    DocumentSyncVerdictInput, PullPageKind, PullPagePosition, get_document_sync_progress,
    record_committed_seed_progress, record_document_sync_verdicts,
};

use crate::NativeSqliteConnection;
use crate::test_support::{
    assert_schema_current, assert_upgrades_from, migrate_through, open_db, query, query_with,
    table_columns,
};

fn direct(
    update_id: &str,
    writer: &str,
    device: &str,
    spans: Vec<(&str, i32, i32)>,
    transparency: TransparencyProofCoords,
) -> IncomingAttributionUpdate {
    IncomingAttributionUpdate {
        update_id: update_id.to_owned(),
        writer_user_id: writer.to_owned(),
        writer_device_id: device.to_owned(),
        writer_key_fingerprint: format!("fp-{writer}-{device}"),
        authority_kind: AttributionAuthorityKind::Direct,
        signed_at: "2026-04-10T00:00:00.000Z".to_owned(),
        server_created_at: "2026-04-10T00:00:01.000Z".to_owned(),
        transparency,
        spans: spans
            .into_iter()
            .map(|(p, s, e)| IncomingAttributionSpan::plain(p.to_owned(), s, e))
            .collect(),
    }
}

fn seed_doc_kind(
    conn: &mut NativeSqliteConnection,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) {
    let _ = query_with(
        conn,
        r#"INSERT OR REPLACE INTO "documents" (app_kind, local_id, document_id, effective_access_level, snapshot_end_version, updated_at) VALUES (?1, ?2, ?3, 'write', 'vv', '2026-04-10T00:00:00.000Z')"#,
        [app_kind, local_id, document_id]
            .into_iter()
            .map(|s| SqlValue::Text(s.to_owned()))
            .collect(),
    );
}

fn seed_doc(conn: &mut NativeSqliteConnection, local_id: &str, document_id: &str) {
    seed_doc_kind(conn, "documents", local_id, document_id);
}

fn migrate_subset_then_latest(
    start_version: u32,
    before_upgrade: impl FnOnce(&mut NativeSqliteConnection),
) -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    migrate_through(&mut conn, start_version);
    before_upgrade(&mut conn);
    assert_upgrades_from(&mut conn, start_version, 2000);
    assert_schema_current(&mut conn, 3000);
    conn
}

#[test]
fn migration_v40_to_v41_drops_attribution_baseline_version() {
    let mut conn = migrate_subset_then_latest(40, |db| {
        for stmt in [
            r#"CREATE TABLE "document_sync_progress" (
                "app_kind" TEXT NOT NULL,
                "local_id" TEXT NOT NULL,
                "document_id" TEXT NOT NULL,
                "through_update_id" TEXT,
                "through_update_count" INTEGER,
                "through_version" TEXT,
                "judge" TEXT,
                "pull_judge" TEXT,
                "pull_sent_cursor" TEXT,
                "reconcile_lost_ops" INTEGER NOT NULL DEFAULT 0,
                "own_peer_ids" TEXT NOT NULL DEFAULT '',
                "attribution_baseline_version" TEXT,
                PRIMARY KEY ("app_kind", "local_id")
            )"#,
            r#"INSERT INTO "document_sync_progress" (
                app_kind, local_id, document_id, through_update_id, through_version,
                own_peer_ids, attribution_baseline_version
            ) VALUES ('documents', 'loc-1', 'doc-1', 'u-1', 'vv-1', '77', 'vv-old')"#,
        ] {
            let _ = query(db, stmt);
        }
    });
    let names = table_columns(&mut conn, "document_sync_progress");
    assert!(!names.iter().any(|c| c == "attribution_baseline_version"));
    let progress = get_document_sync_progress(&mut conn, "documents", "loc-1")
        .unwrap()
        .expect("existing progress row survives DROP COLUMN");
    assert_eq!(progress.document_id, "doc-1");
    assert_eq!(progress.through_update_id.as_deref(), Some("u-1"));
    assert_eq!(progress.through_version.as_deref(), Some("vv-1"));
    assert_eq!(progress.own_peer_ids, vec!["77".to_owned()]);
}

#[test]
fn migration_v35_to_latest_creates_document_verified_attribution_with_gate3_columns() {
    let mut conn = migrate_subset_then_latest(35, |_| {});
    let names = table_columns(&mut conn, "document_verified_attribution");
    for required in [
        "app_kind",
        "local_id",
        "peer_id",
        "start_counter",
        "end_counter",
        "update_id",
        "receive_order",
        "writer_user_id",
        "writer_device_id",
        "writer_key_fingerprint",
        "authority_kind",
        "signed_at",
        "server_created_at",
        "transparency_log_id",
        "transparency_tree_size",
        "transparency_leaf_index",
    ] {
        assert!(
            names.iter().any(|c| c == required),
            "missing column {required} in {names:?}"
        );
    }
}

#[test]
fn attribution_repo_roundtrips_transparency_coords_and_upgrades_local() {
    let mut db = open_db();
    seed_doc(&mut db, "loc-1", "doc-1");

    let local = IncomingAttributionUpdate {
        update_id: "q-local-1".to_owned(),
        writer_user_id: "alice".to_owned(),
        writer_device_id: "dev-a".to_owned(),
        writer_key_fingerprint: "fp-alice-dev-a".to_owned(),
        authority_kind: AttributionAuthorityKind::LocalUncommitted,
        signed_at: String::new(),
        server_created_at: String::new(),
        transparency: TransparencyProofCoords::default(),
        spans: vec![IncomingAttributionSpan::plain("100".to_owned(), 0, 10)],
    };
    assert_eq!(
        record_document_verified_attribution(&mut db, "documents", "loc-1", &[local]).unwrap(),
        1
    );

    let coords = TransparencyProofCoords {
        log_id: Some("global-log-v1".to_owned()),
        tree_size: Some(42),
        leaf_index: Some(17),
    };
    let u1 = direct("u-1", "alice", "dev-a", vec![("100", 0, 6)], coords.clone());
    assert_eq!(
        record_document_verified_attribution(
            &mut db,
            "documents",
            "loc-1",
            std::slice::from_ref(&u1),
        )
        .unwrap(),
        2
    );
    let rows = list_document_verified_attribution(&mut db, "documents", "loc-1").unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].authority_kind, AttributionAuthorityKind::Direct);
    assert_eq!((rows[0].start_counter, rows[0].end_counter), (0, 6));
    assert_eq!(rows[0].receive_order, 1);
    assert_eq!(rows[0].transparency, coords);
    assert_eq!(
        rows[1].authority_kind,
        AttributionAuthorityKind::LocalUncommitted
    );
    assert_eq!((rows[1].start_counter, rows[1].end_counter), (6, 10));
    assert_eq!(rows[1].receive_order, 0);
    assert_eq!(rows[1].transparency, TransparencyProofCoords::default());

    assert_eq!(
        record_document_verified_attribution(&mut db, "documents", "loc-1", &[u1]).unwrap(),
        0
    );
    assert_eq!(
        delete_local_uncommitted_attribution(&mut db, "documents", "loc-1").unwrap(),
        1
    );
    let after_clear = list_document_verified_attribution(&mut db, "documents", "loc-1").unwrap();
    assert_eq!(after_clear.len(), 1);
    assert_eq!(after_clear[0].update_id, "u-1");
}

#[test]
fn attribution_repo_cleans_up_on_progress_rebind_and_document_delete() {
    let mut db = open_db();
    seed_doc(&mut db, "loc-1", "doc-1");
    let u1 = direct(
        "u-1",
        "alice",
        "dev-a",
        vec![("100", 0, 6)],
        TransparencyProofCoords::default(),
    );
    assert_eq!(
        record_document_verified_attribution(&mut db, "documents", "loc-1", &[u1]).unwrap(),
        1
    );

    record_committed_seed_progress(
        &mut db,
        "documents",
        "loc-1",
        "doc-1",
        "u-1",
        "vv1",
        "judge-1",
    )
    .unwrap();
    assert_eq!(
        list_document_verified_attribution(&mut db, "documents", "loc-1")
            .unwrap()
            .len(),
        1
    );
    seed_doc(&mut db, "loc-1", "doc-2");
    let _ = record_document_sync_verdicts(
        &mut db,
        &DocumentSyncVerdictInput {
            app_kind: "documents",
            local_id: "loc-1",
            document_id: "doc-2",
            judge: "judge-1",
            now_iso: "2026-04-10T00:01:00.000Z",
            accepted_update_ids: &[],
            voids: &[],
            preemptions: &[],
            pull_page: Some(&PullPagePosition {
                kind: PullPageKind::Single,
                sent_cursor: None,
                through_update_count: 1,
                through_update_id: Some("u-doc2".to_owned()),
            }),
        },
    )
    .unwrap();
    assert_eq!(
        list_document_verified_attribution(&mut db, "documents", "loc-1").unwrap(),
        Vec::new(),
        "rebinding document_sync_progress to doc-2 must clear doc-1 attribution rows"
    );

    let u2 = direct(
        "u-2",
        "bob",
        "dev-b",
        vec![("200", 0, 3)],
        TransparencyProofCoords::default(),
    );
    assert_eq!(
        replace_document_verified_attribution(&mut db, "documents", "loc-1", &[u2]).unwrap(),
        1
    );
    assert!(delete_document_local_records(&mut db, "documents", "loc-1").unwrap());
    assert_eq!(
        list_document_verified_attribution(&mut db, "documents", "loc-1").unwrap(),
        Vec::new()
    );
    assert_eq!(
        delete_document_verified_attribution(&mut db, "documents", "loc-1").unwrap(),
        0
    );
}

fn seed_rebound_container_fixture(db: &mut NativeSqliteConnection, meta_kind: &str) {
    upsert_container(
        db,
        &ContainerRecord {
            id: "ctr-1".to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: Some("meta-old".to_owned()),
            system_slot: None,
            display_name: Some("Folder".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: false,
            local_created_at: "2026-04-10T00:00:00.000Z".to_owned(),
            local_updated_at: "2026-04-10T00:00:00.000Z".to_owned(),
            server_created_at: Some("2026-04-10T00:00:00.000Z".to_owned()),
            server_updated_at: Some("2026-04-10T00:00:00.000Z".to_owned()),
        },
    )
    .unwrap();
    seed_doc_kind(db, meta_kind, "ctr-1", "meta-old");
    record_committed_seed_progress(db, meta_kind, "ctr-1", "meta-old", "u-old", "vv", "judge-1")
        .unwrap();
    let old_attr = direct(
        "u-old",
        "alice",
        "dev-a",
        vec![("1", 0, 2)],
        TransparencyProofCoords::default(),
    );
    assert_eq!(
        record_document_verified_attribution(db, meta_kind, "ctr-1", &[old_attr]).unwrap(),
        1
    );
}

#[test]
fn container_role_rebind_push_then_pull_preserves_pushed_attribution() {
    const META_KIND: &str = "container-metadata";
    let mut db = open_db();
    seed_rebound_container_fixture(&mut db, META_KIND);

    // Rebind container metadata document from meta-old to meta-new.
    let _ = confirm_container_identity(
        &mut db,
        &SignedContainerIdentity {
            container_id: "ctr-1",
            organization_id: "org-1",
            parent_id: None,
            metadata_document_id: "meta-new",
            system_slot: None,
        },
    )
    .unwrap();
    assert_eq!(
        list_document_verified_attribution(&mut db, META_KIND, "ctr-1").unwrap(),
        Vec::new()
    );
    assert_eq!(
        get_document_sync_progress(&mut db, META_KIND, "ctr-1").unwrap(),
        None
    );

    // Push a rename on meta-new, recording Direct attribution, then settle pull verdicts.
    let pushed = direct(
        "u-new-push",
        "alice",
        "dev-a",
        vec![("2", 0, 4)],
        TransparencyProofCoords::default(),
    );
    assert_eq!(
        record_document_verified_attribution(&mut db, META_KIND, "ctr-1", &[pushed]).unwrap(),
        1
    );
    let _ = record_document_sync_verdicts(
        &mut db,
        &DocumentSyncVerdictInput {
            app_kind: META_KIND,
            local_id: "ctr-1",
            document_id: "meta-new",
            judge: "judge-1",
            now_iso: "2026-04-10T00:02:00.000Z",
            accepted_update_ids: &[],
            voids: &[],
            preemptions: &[],
            pull_page: Some(&PullPagePosition {
                kind: PullPageKind::Single,
                sent_cursor: None,
                through_update_count: 1,
                through_update_id: Some("u-new-push".to_owned()),
            }),
        },
    )
    .unwrap();
    let surviving = list_document_verified_attribution(&mut db, META_KIND, "ctr-1").unwrap();
    assert_eq!(surviving.len(), 1);
    assert_eq!(surviving[0].update_id, "u-new-push");
}
