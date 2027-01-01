#![allow(clippy::unwrap_used, clippy::indexing_slicing)]

use tearleads_client::repos::documents::{DocumentRecord, upsert_document};
use tearleads_sqlite::NativeSqliteConnection;

use super::*;
use crate::crdt::{create_document_with_peer_id, encode_version_vector};
use crate::test_support::synced_document;

fn test_alice_author() -> LocalUncommittedAuthor {
    LocalUncommittedAuthor {
        writer_user_id: "alice".to_owned(),
        writer_device_id: "dev-a".to_owned(),
        writer_key_fingerprint: "fp-a".to_owned(),
    }
}

#[test]
fn committed_version_prevents_committed_own_peer_ops_from_being_marked_local_uncommitted() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    tearleads_client::schema::ensure_full_database_schema(&mut db, 1000).unwrap();

    let doc = create_document_with_peer_id(77).unwrap();
    doc.get_text("text").insert(0, "hello").unwrap();
    let committed_vv = encode_version_vector(&doc);
    doc.get_text("text").insert(5, " world").unwrap();
    let snapshot_vv = encode_version_vector(&doc);

    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            committed_version: Some(committed_vv),
            snapshot_end_version: snapshot_vv,
            updated_at: "2026-04-10T00:00:00.000Z".to_owned(),
            ..synced_document("documents", "loc-1", "doc-1")
        },
    )
    .unwrap();

    let view = read_document_attribution_ledger(
        &mut db,
        "documents",
        "loc-1",
        Some(77),
        &test_alice_author(),
    )
    .unwrap();
    assert_eq!(view.len(), 1);
    assert_eq!(view[0].peer_id, "77");
    assert_eq!(
        view[0].authority_kind,
        AttributionAuthorityKind::LocalUncommitted
    );
    assert_eq!((view[0].start_counter, view[0].end_counter), (5, 11));
}

#[test]
fn corrupt_committed_version_fails_closed() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    tearleads_client::schema::ensure_full_database_schema(&mut db, 1000).unwrap();
    let _ = upsert_document(
        &mut db,
        &DocumentRecord {
            committed_version: Some("!!!not-a-vv!!!".to_owned()),
            updated_at: "2026-04-10T00:00:00.000Z".to_owned(),
            ..synced_document("documents", "bad-committed", "doc-1")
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
