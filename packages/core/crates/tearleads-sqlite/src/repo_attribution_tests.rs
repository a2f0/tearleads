#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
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
    DocumentSyncVerdictInput, PullPageKind, PullPagePosition, record_committed_seed_progress,
    record_document_sync_verdicts,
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

fn seed_doc(conn: &mut NativeSqliteConnection, local_id: &str, document_id: &str) {
    let _ = upsert_document(
        conn,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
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

#[test]
fn migration_v35_to_v36_creates_document_verified_attribution_with_gate3_columns() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let up_to_v35 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..34];
    assert_eq!(up_to_v35.last().unwrap().version, 35);
    let _ = migrate_local_schema_subset(&mut conn, up_to_v35, 1000, |_| Ok(())).unwrap();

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
