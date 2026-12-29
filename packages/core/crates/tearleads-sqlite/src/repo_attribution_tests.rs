#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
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
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, delete_document_local_records, upsert_document,
};
use tearleads_client::repos::verdicts::{
    DocumentSyncVerdictInput, PullPageKind, PullPagePosition, get_document_sync_progress,
    record_committed_seed_progress, record_document_sync_verdicts,
};
use tearleads_client::schema::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, LOCAL_SCHEMA_LATEST_VERSION, ensure_full_database_schema,
    migrate_local_schema, migrate_local_schema_subset,
};

use crate::NativeSqliteConnection;

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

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
            .map(|(p, s, e)| IncomingAttributionSpan {
                peer_id: p.to_owned(),
                start_counter: s,
                end_counter: e,
            })
            .collect(),
    }
}

fn seed_doc_kind(
    conn: &mut NativeSqliteConnection,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
) {
    let _ = upsert_document(
        conn,
        &DocumentRecord {
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(document_id.to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: "vv".to_owned(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-10T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
}

fn seed_doc(conn: &mut NativeSqliteConnection, local_id: &str, document_id: &str) {
    seed_doc_kind(conn, "documents", local_id, document_id);
}

fn seed_v35_synced_doc(conn: &mut NativeSqliteConnection) {
    for stmt in [
        r#"CREATE TABLE "documents" ("app_kind" TEXT NOT NULL, "local_id" TEXT NOT NULL, "document_id" TEXT, "committed_version" TEXT, "snapshot_end_version" TEXT NOT NULL, "updated_at" TEXT NOT NULL, PRIMARY KEY ("app_kind", "local_id"))"#,
        r#"CREATE TABLE "document_sync_progress" ("app_kind" TEXT NOT NULL, "local_id" TEXT NOT NULL, "document_id" TEXT NOT NULL, "through_update_id" TEXT, "through_update_count" INTEGER, "through_version" TEXT, "judge" TEXT, "pull_judge" TEXT, "pull_sent_cursor" TEXT, "reconcile_lost_ops" INTEGER NOT NULL DEFAULT 0, "own_peer_ids" TEXT NOT NULL DEFAULT '', PRIMARY KEY ("app_kind", "local_id"))"#,
        r#"INSERT INTO "documents" (app_kind, local_id, document_id, committed_version, snapshot_end_version, updated_at) VALUES ('documents', 'pre-loc', 'pre-doc', 'vv-pre-v36', 'vv-pre-v36', '2026-04-10T00:00:00.000Z')"#,
        r#"INSERT INTO "document_sync_progress" (app_kind, local_id, document_id, through_update_id, through_version) VALUES ('documents', 'pre-loc', 'pre-doc', 'u-pre', 'vv-pre-v36')"#,
        r#"INSERT INTO "documents" (app_kind, local_id, document_id, committed_version, snapshot_end_version, updated_at) VALUES ('documents', 'rebound-committed', 'doc-new', 'vv-new', 'vv-new', '2026-04-10T00:00:00.000Z')"#,
        r#"INSERT INTO "document_sync_progress" (app_kind, local_id, document_id, through_update_id, through_version) VALUES ('documents', 'rebound-committed', 'doc-old', 'u-old', 'vv-old')"#,
        r#"INSERT INTO "documents" (app_kind, local_id, document_id, committed_version, snapshot_end_version, updated_at) VALUES ('documents', 'rebound-empty', 'doc-new-2', NULL, '', '2026-04-10T00:00:00.000Z')"#,
        r#"INSERT INTO "document_sync_progress" (app_kind, local_id, document_id, through_update_id, through_version) VALUES ('documents', 'rebound-empty', 'doc-old-2', 'u-old-2', 'vv-old-2')"#,
    ] {
        let _ = conn
            .exec(&SqlQuery {
                sql: stmt.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }
}

#[test]
fn migration_v35_to_v36_creates_document_verified_attribution_with_gate3_columns() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let up_to_v35 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..34];
    assert_eq!(up_to_v35.last().unwrap().version, 35);
    let _ = migrate_local_schema_subset(&mut conn, up_to_v35, 1000, |_| Ok(())).unwrap();
    seed_v35_synced_doc(&mut conn);

    let state = migrate_local_schema(&mut conn, 2000).unwrap();
    assert_eq!(
        state,
        LocalSchemaState::Behind {
            version: 35,
            pending_versions: vec![LOCAL_SCHEMA_LATEST_VERSION],
        }
    );
    assert_eq!(
        migrate_local_schema(&mut conn, 3000).unwrap(),
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION,
        }
    );
    let progress = get_document_sync_progress(&mut conn, "documents", "pre-loc")
        .unwrap()
        .expect("pre-v36 progress row preserved");
    assert_eq!(
        progress.attribution_baseline_version.as_deref(),
        Some("vv-pre-v36")
    );
    let rebound_committed = get_document_sync_progress(&mut conn, "documents", "rebound-committed")
        .unwrap()
        .expect("rebound committed doc recreated under new document_id");
    assert_eq!(rebound_committed.document_id, "doc-new");
    assert_eq!(rebound_committed.through_version, None);
    assert_eq!(
        rebound_committed.attribution_baseline_version.as_deref(),
        Some("vv-new")
    );
    assert_eq!(
        get_document_sync_progress(&mut conn, "documents", "rebound-empty").unwrap(),
        None,
        "stale mismatched progress row with no committed version must be deleted"
    );

    let cols = conn
        .exec(&SqlQuery {
            sql: "SELECT name FROM pragma_table_info('document_verified_attribution')".to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let names: Vec<String> = cols
        .rows
        .into_iter()
        .filter_map(|r| match r.columns.get("name") {
            Some(SqlValue::Text(s)) => Some(s.clone()),
            _ => None,
        })
        .collect();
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
        spans: vec![IncomingAttributionSpan {
            peer_id: "100".to_owned(),
            start_counter: 0,
            end_counter: 10,
        }],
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

#[test]
fn rebinding_via_pulling_or_abandoned_clears_attribution_baseline() {
    let mut db = open_db();
    for (local_id, page_kind) in [
        ("loc-pulling", PullPageKind::First),
        ("loc-held", PullPageKind::Held),
    ] {
        seed_doc(&mut db, local_id, "doc-1");
        record_committed_seed_progress(&mut db, "documents", local_id, "doc-1", "u-1", "vv1", "j1")
            .unwrap();
        let _ = db
            .exec(&SqlQuery {
                sql: r#"UPDATE "document_sync_progress" SET attribution_baseline_version = 'vv-old' WHERE app_kind = 'documents' AND local_id = ?1"#.to_owned(),
                bindings: vec![SqlValue::Text(local_id.to_owned())],
            })
            .unwrap();
        seed_doc(&mut db, local_id, "doc-2");
        let _ = record_document_sync_verdicts(
            &mut db,
            &DocumentSyncVerdictInput {
                app_kind: "documents",
                local_id,
                document_id: "doc-2",
                judge: "j1",
                now_iso: "2026-04-10T00:01:00.000Z",
                accepted_update_ids: &[],
                voids: &[],
                preemptions: &[],
                pull_page: Some(&PullPagePosition {
                    kind: page_kind,
                    sent_cursor: None,
                    through_update_count: 1,
                    through_update_id: Some("u-doc2".to_owned()),
                }),
            },
        )
        .unwrap();
        let progress = get_document_sync_progress(&mut db, "documents", local_id)
            .unwrap()
            .expect("progress row updated");
        assert_eq!(progress.document_id, "doc-2");
        assert_eq!(progress.attribution_baseline_version, None);
    }
}
