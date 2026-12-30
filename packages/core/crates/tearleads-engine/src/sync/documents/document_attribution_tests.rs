#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::schema::migrate_local_schema;
use tearleads_sqlite::NativeSqliteConnection;

use super::*;
use crate::crdt::{create_document_with_peer_id, encode_version_vector};

fn test_alice_author() -> LocalUncommittedAuthor {
    LocalUncommittedAuthor {
        writer_user_id: "alice".to_owned(),
        writer_device_id: "dev-a".to_owned(),
        writer_key_fingerprint: "fp-a".to_owned(),
    }
}

#[test]
fn v35_upgrade_keeps_pre_ledger_committed_edits_unknown_and_blocks_later_overclaim() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    tearleads_client::schema::ensure_full_database_schema(&mut db, 1000).unwrap();
    // Simulate a v35 database right before v36 migration runs: drop the v36
    // table and remove the v36 migration record + baseline column.
    for stmt in [
        r#"DROP TABLE "document_verified_attribution""#,
        r#"DROP TABLE "document_sync_progress""#,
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
             PRIMARY KEY ("app_kind", "local_id")
           )"#,
        r#"DELETE FROM "local_schema_migrations" WHERE version >= 36"#,
    ] {
        let _ = db
            .exec(&SqlQuery {
                sql: stmt.to_owned(),
                bindings: Vec::new(),
            })
            .unwrap();
    }

    let doc = create_document_with_peer_id(77).unwrap();
    doc.get_text("text").insert(0, "hello").unwrap();
    let pre_v36_vv = encode_version_vector(&doc);
    doc.get_text("text").insert(5, " world").unwrap();
    let post_v36_vv = encode_version_vector(&doc);

    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: "loc-1".to_owned(),
            document_id: Some("doc-1".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: Some(pre_v36_vv.clone()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: pre_v36_vv.clone(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-10T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "document_sync_progress"
                    (app_kind, local_id, document_id, through_update_id, through_version, own_peer_ids)
                    VALUES ('documents', 'loc-1', 'doc-1', 'u-pre', ?1, '77')"#
                .to_owned(),
            bindings: vec![SqlValue::Text(pre_v36_vv.clone())],
        })
        .unwrap();

    let _ = migrate_local_schema(&mut db, 2000).unwrap();
    let author = test_alice_author();

    // Pre-v36 committed counters are NOT misclassified as `local_uncommitted`.
    let view =
        read_document_attribution_ledger(&mut db, "documents", "loc-1", Some(77), &author).unwrap();
    assert_eq!(view, Vec::new());

    // A post-v36 update overlapping [0, 11) only receives credit for [5, 11).
    let incoming = build_verified_incoming_update(&VerifiedSpanUpdateInput {
        update_id: "u-post",
        partial_start_vv: &empty_version_vector(),
        partial_end_vv: &post_v36_vv,
        writer_user_id: "mallory",
        writer_device_id: "dev-m",
        writer_key_fingerprint: "fp-m",
        signed_at: "2026-04-10T00:01:00.000Z",
        server_created_at: "2026-04-10T00:01:01.000Z",
        transparency: None,
        peer_claims: None,
    })
    .unwrap();
    let written = record_document_verified_attribution_in_tx(
        &mut db,
        "documents",
        "loc-1",
        std::slice::from_ref(&incoming),
    )
    .unwrap();
    assert_eq!(written, 1);
    let stored = list_document_verified_attribution(&mut db, "documents", "loc-1").unwrap();
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].peer_id, "77");
    assert_eq!((stored[0].start_counter, stored[0].end_counter), (5, 11));
    assert_eq!(stored[0].writer_user_id, "mallory");
}

#[test]
fn corrupt_baseline_or_committed_version_fails_closed() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    tearleads_client::schema::ensure_full_database_schema(&mut db, 1000).unwrap();
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "document_sync_progress"
                    (app_kind, local_id, document_id, attribution_baseline_version)
                    VALUES ('documents', 'bad-base', 'doc-1', '!!!not-a-vv!!!')"#
                .to_owned(),
            bindings: Vec::new(),
        })
        .unwrap();
    let err = read_attribution_baseline_spans(&mut db, "documents", "bad-base").unwrap_err();
    assert!(matches!(err, RepoError::CorruptRow { .. }));
    let msg = err.to_string();
    assert!(msg.contains("document_sync_progress"), "unexpected: {msg}");
    assert!(
        msg.contains("attribution_baseline_version"),
        "unexpected: {msg}"
    );
    assert!(
        read_document_attribution_ledger(
            &mut db,
            "documents",
            "bad-base",
            None,
            &test_alice_author()
        )
        .is_err()
    );
}
