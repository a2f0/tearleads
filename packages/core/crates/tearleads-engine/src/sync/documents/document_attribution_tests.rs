#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_sqlite::NativeSqliteConnection;

use super::*;

fn test_alice_author() -> LocalUncommittedAuthor {
    LocalUncommittedAuthor {
        writer_user_id: "alice".to_owned(),
        writer_device_id: "dev-a".to_owned(),
        writer_key_fingerprint: "fp-a".to_owned(),
    }
}

#[test]
fn corrupt_committed_version_fails_closed() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    tearleads_client::schema::ensure_full_database_schema(&mut db, 1000).unwrap();
    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: "bad-committed".to_owned(),
            document_id: Some("doc-1".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: Some("!!!not-a-vv!!!".to_owned()),
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-10T00:00:00.000Z".to_owned(),
        },
    )
    .unwrap();
    let err = read_committed_version_spans(&mut db, "documents", "bad-committed").unwrap_err();
    assert!(matches!(err, RepoError::CorruptRow { .. }));
    let msg = err.to_string();
    assert!(msg.contains("documents"), "unexpected: {msg}");
    assert!(msg.contains("committed_version"), "unexpected: {msg}");
    assert!(
        read_document_attribution_ledger(
            &mut db,
            "documents",
            "bad-committed",
            None,
            &test_alice_author()
        )
        .is_err()
    );
}
