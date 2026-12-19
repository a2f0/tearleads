#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Rebuilding a document from its stored tail decodes each update's metadata
//! once and hands it to the batch import. These tests hold that import to
//! [`import_updates`], which decodes it itself.

use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::document_shape::read_document_text;
use crate::crdt::{
    EngineCrdtError, ImportKind, create_document_with_peer_id, encode_base64,
    encode_version_vector, export_full_history_snapshot, export_updates_since,
    get_import_blob_metadata, import_decoded_updates, import_updates,
};
use crate::sync::SyncError;
use crate::sync::tail_settlement::reconstruct_document_from_storage;

const APP: &str = "notes";
const DOC: &str = "doc-tail";

fn open() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

/// Four edits by one peer, each exported as the update that follows the one
/// before, and the text after each.
fn edits() -> (Vec<Vec<u8>>, Vec<String>) {
    let doc = create_document_with_peer_id(7).unwrap();
    let mut updates = Vec::new();
    let mut texts = Vec::new();
    let mut since: Option<String> = None;
    for word in ["one ", "two ", "three ", "four"] {
        let text = doc.get_text("text");
        text.insert(text.len_unicode(), word).unwrap();
        doc.commit();
        updates.push(export_updates_since(&doc, since.as_deref()).unwrap());
        since = Some(encode_version_vector(&doc));
        texts.push(read_document_text(&doc));
    }
    (updates, texts)
}

fn store(conn: &mut NativeSqliteConnection, rows: &[(&str, &[u8])]) {
    let rows: Vec<DocumentHistoryUpdate> = rows
        .iter()
        .enumerate()
        .map(|(at, (id, bytes))| DocumentHistoryUpdate {
            id: (*id).to_owned(),
            app_kind: APP.to_owned(),
            local_id: DOC.to_owned(),
            update_data: encode_base64(bytes),
            created_at: format!("2026-04-01T00:00:{at:02}Z"),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Local,
                rekey_count: 0,
            },
        })
        .collect();
    append_history_updates(conn, &rows).unwrap();
}

fn rebuilt_text(conn: &mut NativeSqliteConnection) -> Result<String, SyncError> {
    reconstruct_document_from_storage(conn, APP, DOC, 9)
        .map(|rebuilt| read_document_text(&rebuilt.doc))
}

fn is_unresolved(result: &Result<String, SyncError>) -> bool {
    matches!(
        result,
        Err(SyncError::Crdt(EngineCrdtError::UnresolvedDependencies {
            kind: ImportKind::Updates
        }))
    )
}

#[test]
fn a_stored_tail_rebuilds_the_document_in_any_stored_order() {
    let (updates, texts) = edits();
    let mut conn = open();
    // Stored out of causal order: the batch import resolves it.
    store(
        &mut conn,
        &[
            ("u3", &updates[2]),
            ("u1", &updates[0]),
            ("u4", &updates[3]),
            ("u2", &updates[1]),
        ],
    );
    assert_eq!(rebuilt_text(&mut conn).unwrap(), texts[3]);
    assert_eq!(rebuilt_text(&mut open()).unwrap(), "");
}

#[test]
fn a_tail_with_a_missing_update_is_refused() {
    let (updates, _) = edits();
    for stored in [
        vec![("u2", updates[1].as_slice())],
        vec![("u1", updates[0].as_slice()), ("u3", updates[2].as_slice())],
        vec![
            ("u4", updates[3].as_slice()),
            ("u1", updates[0].as_slice()),
            ("u2", updates[1].as_slice()),
        ],
    ] {
        let mut conn = open();
        store(&mut conn, &stored);
        let result = rebuilt_text(&mut conn);
        assert!(is_unresolved(&result), "{result:?}");
    }
}

#[test]
fn a_snapshot_row_among_updates_keeps_each_update_with_its_metadata() {
    let (updates, texts) = edits();
    // A snapshot of the first two edits, as a tail row.
    let through_two = create_document_with_peer_id(7).unwrap();
    import_updates(&through_two, &updates[..2]).unwrap();
    let snapshot = export_full_history_snapshot(&through_two).unwrap();

    let mut conn = open();
    store(
        &mut conn,
        &[
            ("u3", &updates[2]),
            ("snap", &snapshot),
            ("u4", &updates[3]),
        ],
    );
    assert_eq!(rebuilt_text(&mut conn).unwrap(), texts[3]);

    // The snapshot covers two edits; the fourth still lacks the third.
    let mut conn = open();
    store(&mut conn, &[("snap", &snapshot), ("u4", &updates[3])]);
    let result = rebuilt_text(&mut conn);
    assert!(is_unresolved(&result), "{result:?}");
}

#[test]
fn a_tail_row_that_is_not_an_update_is_refused() {
    let (updates, _) = edits();
    let mut conn = open();
    store(
        &mut conn,
        &[("u1", &updates[0]), ("junk", b"not a loro update")],
    );
    assert!(matches!(
        rebuilt_text(&mut conn),
        Err(SyncError::Crdt(EngineCrdtError::Loro(_)))
    ));
}

#[test]
fn importing_decoded_updates_is_importing_updates() {
    let (updates, texts) = edits();
    let decoded: Vec<(Vec<u8>, _)> = updates
        .iter()
        .map(|update| (update.clone(), get_import_blob_metadata(update).unwrap()))
        .collect();

    for through in 0..=updates.len() {
        let from_decoded = create_document_with_peer_id(9).unwrap();
        import_decoded_updates(&from_decoded, &decoded[..through]).unwrap();
        let plain = create_document_with_peer_id(9).unwrap();
        import_updates(&plain, &updates[..through]).unwrap();
        assert_eq!(
            encode_version_vector(&from_decoded),
            encode_version_vector(&plain)
        );
        assert_eq!(
            read_document_text(&from_decoded),
            read_document_text(&plain)
        );
        if through > 0 {
            assert_eq!(read_document_text(&from_decoded), texts[through - 1]);
        }
    }

    // Both refuse an update whose dependency is absent.
    for (from, to) in [(1, 2), (2, 4)] {
        let from_decoded = create_document_with_peer_id(9).unwrap();
        let plain = create_document_with_peer_id(9).unwrap();
        let refused = [
            import_decoded_updates(&from_decoded, &decoded[from..to]),
            import_updates(&plain, &updates[from..to]),
        ];
        for result in refused {
            assert!(
                matches!(
                    result,
                    Err(EngineCrdtError::UnresolvedDependencies {
                        kind: ImportKind::Updates
                    })
                ),
                "{result:?}"
            );
        }
    }
}
