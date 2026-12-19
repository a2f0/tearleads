//! Writes that find the stored row already right, or right but for a time:
//! what they skip, and that a row that differs at all is not taken for one.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, DocumentSyncFailure, get_document,
    touch_or_upsert_document, upsert_document, upsert_document_projection,
};
use tearleads_client::repos::search::{DocumentSearchEntry, upsert_document_search_entry};

use crate::NativeSqliteConnection;
use crate::repo_containers_tests::open_migrated_db;
use crate::repo_docs_tests::sample_document;

const WORD: &str = "document_search_fts_word";
const TRIGRAM: &str = "document_search_fts_trigram";

fn query(conn: &mut NativeSqliteConnection, sql: &str) -> SqlQueryResult {
    conn.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap()
}

/// The rows `write` changed, those FTS5 keeps for itself included.
fn rows_written(
    conn: &mut NativeSqliteConnection,
    write: impl FnOnce(&mut NativeSqliteConnection),
) -> i64 {
    let total = |conn: &mut NativeSqliteConnection| {
        match query(conn, "SELECT total_changes() AS n").rows[0]
            .columns
            .get("n")
        {
            Some(SqlValue::Integer(n)) => Some(*n),
            _ => None,
        }
        .unwrap()
    };
    let before = total(conn);
    write(conn);
    total(conn) - before
}

fn entry() -> DocumentSearchEntry {
    let [
        title,
        structured_text,
        attachment_text,
        body_text,
        type_text,
    ] = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"].map(str::to_owned);
    DocumentSearchEntry {
        local_id: "loc-1".to_owned(),
        title,
        structured_text,
        attachment_text,
        body_text,
        type_text,
        index_version: 2,
        snapshot_end_version: "vv-1".to_owned(),
    }
}

/// Whether each FTS5 table finds `term`, after each agrees with the content.
fn finds(conn: &mut NativeSqliteConnection, term: &str) -> [bool; 2] {
    [WORD, TRIGRAM].map(|fts| {
        let _ = query(
            conn,
            &format!(r#"INSERT INTO "{fts}" ("{fts}", rank) VALUES ('integrity-check', 1)"#),
        );
        let sql = format!(r#"SELECT rowid FROM "{fts}" WHERE "{fts}" MATCH '{term}'"#);
        !query(conn, &sql).rows.is_empty()
    })
}

#[test]
fn a_search_entry_stored_with_the_same_text_keeps_its_index_entries() {
    let mut conn = open_migrated_db();
    let rowid = upsert_document_search_entry(&mut conn, &entry()).unwrap();
    let mut written = |next: &DocumentSearchEntry| {
        rows_written(&mut conn, |conn| {
            assert_eq!(upsert_document_search_entry(conn, next).unwrap(), rowid);
        })
    };
    assert_eq!(written(&entry()), 0);

    // The backfill counts a row as current by its version vector, so that is
    // stored, and only that.
    let mut next = entry();
    next.snapshot_end_version = "vv-2".to_owned();
    assert_eq!(written(&next), 1);

    next.index_version = 3;
    assert!(written(&next) > 1);
    let stored = query(&mut conn, r#"SELECT * FROM "document_search_content""#);
    let columns = &stored.rows[0].columns;
    assert_eq!(
        columns.get("snapshot_end_version"),
        Some(&SqlValue::Text("vv-2".to_owned()))
    );
    assert_eq!(columns.get("index_version"), Some(&SqlValue::Integer(3)));
    assert_eq!(finds(&mut conn, "Alpha"), [true, true]);
}

#[test]
fn a_search_entry_with_any_text_changed_is_indexed_again() {
    type Field = fn(&mut DocumentSearchEntry) -> &mut String;
    let fields: [(Field, &str, bool); 5] = [
        (|entry| &mut entry.title, "Alpha", true),
        (|entry| &mut entry.structured_text, "Bravo", true),
        (|entry| &mut entry.attachment_text, "Charlie", true),
        (|entry| &mut entry.body_text, "Delta", true),
        (|entry| &mut entry.type_text, "Echo", false),
    ];
    for (field, old, in_trigram) in fields {
        let mut conn = open_migrated_db();
        let _ = upsert_document_search_entry(&mut conn, &entry()).unwrap();
        assert_eq!(finds(&mut conn, old), [true, in_trigram], "{old}");
        let mut next = entry();
        "Foxtrot".clone_into(field(&mut next));
        let _ = upsert_document_search_entry(&mut conn, &next).unwrap();
        assert_eq!(finds(&mut conn, old), [false, false], "{old}");
        assert_eq!(finds(&mut conn, "Foxtrot"), [true, in_trigram], "{old}");
    }
}

/// Counts the upserts into `table` that `write` falls back to.
fn upserts(
    conn: &mut NativeSqliteConnection,
    table: &str,
    write: impl FnOnce(&mut Counting<'_>),
) -> usize {
    let mut counting = Counting {
        inner: conn,
        upsert: format!(r#"INSERT INTO "{table}""#),
        seen: 0,
    };
    write(&mut counting);
    counting.seen
}

struct Counting<'a> {
    inner: &'a mut NativeSqliteConnection,
    upsert: String,
    seen: usize,
}

impl StoragePort for Counting<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.seen += usize::from(query.sql.starts_with(&self.upsert));
        self.inner.exec(query)
    }
}

fn summary() -> DocumentProjectionRecord {
    DocumentProjectionRecord {
        local_id: "loc-1".to_owned(),
        document_id: None,
        container_id: Some("ctr-1".to_owned()),
        organization_id: Some("org-1".to_owned()),
        document_kind: "note".to_owned(),
        icon: None,
        title: "Alpha".to_owned(),
        updated_at: "2026-01-01".to_owned(),
    }
}

#[test]
fn a_summary_is_stored_whichever_of_its_columns_moved() {
    let change: [fn(&mut DocumentProjectionRecord); 9] = [
        |_| (),
        |next| next.document_id = Some("srv-1".to_owned()),
        |next| next.container_id = Some("ctr-2".to_owned()),
        |next| next.container_id = None,
        |next| next.organization_id = Some("org-2".to_owned()),
        |next| next.organization_id = None,
        |next| next.document_kind = "task-list".to_owned(),
        |next| next.icon = Some("star".to_owned()),
        |next| next.title = "Bravo".to_owned(),
    ];
    for (at, change) in change.iter().enumerate() {
        let mut next = summary();
        change(&mut next);
        next.updated_at = "2026-01-02".to_owned();
        let store = |conn: &mut NativeSqliteConnection| {
            let fell_back = upserts(conn, "document_projection", |conn| {
                upsert_document_projection(conn, &next, "text", None).unwrap();
            });
            let stored = query(conn, r#"SELECT * FROM "document_projection""#);
            (fell_back, stored)
        };
        let mut conn = open_migrated_db();
        upsert_document_projection(&mut conn, &summary(), "text", None).unwrap();
        let (fell_back, stored) = store(&mut conn);
        assert_eq!((1, stored), store(&mut open_migrated_db()), "{at}");
        // The first change is of `updated_at` alone.
        assert_eq!(fell_back, usize::from(at > 0), "{at}");
    }
}

fn failure(code: Option<&str>, message: &str, attempted_at: &str) -> DocumentSyncFailure {
    DocumentSyncFailure::Failed {
        code: code.map(str::to_owned),
        message: message.to_owned(),
        attempted_at: attempted_at.to_owned(),
    }
}

/// [`sample_document`], after a sync that failed.
fn document() -> DocumentRecord {
    DocumentRecord {
        sync_failure: failure(Some("offline"), "no network", "2026-01-01"),
        ..sample_document()
    }
}

#[test]
fn a_document_is_stored_whichever_of_its_columns_moved() {
    let change: [fn(&mut DocumentRecord); 18] = [
        |_| (),
        |next| next.last_commit_lsn = Some("0/20".to_owned()),
        |next| next.document_id = Some("srv-2".to_owned()),
        |next| next.access_epoch = 2,
        |next| next.access_state_hash = None,
        |next| next.effective_access_level = "read".to_owned(),
        |next| next.pending_base_version = None,
        |next| next.pull_continuation = Some("page-2".to_owned()),
        |next| next.peer_salt = Some("salt".to_owned()),
        |next| next.committed_version = Some("v2".to_owned()),
        |next| next.recovery_generation = 1,
        |next| next.recovery_document_id = Some("srv-3".to_owned()),
        |next| next.snapshot_end_version = "v3".to_owned(),
        |next| next.restored_from_backup = false,
        |next| next.sync_failure = failure(None, "no network", "2026-01-01"),
        |next| next.sync_failure = failure(Some("offline"), "timed out", "2026-01-01"),
        |next| next.sync_failure = failure(Some("offline"), "no network", "2026-01-02"),
        |next| next.sync_failure = DocumentSyncFailure::None,
    ];
    for (at, change) in change.iter().enumerate() {
        let stored = document();
        let mut next = stored.clone();
        change(&mut next);
        next.updated_at = "2026-01-02".to_owned();
        let mut conn = open_migrated_db();
        assert!(upsert_document(&mut conn, &stored).unwrap());
        let fell_back = upserts(&mut conn, "documents", |conn| {
            assert!(touch_or_upsert_document(conn, &next).unwrap());
        });
        // The first two changes are of `updated_at` and `last_commit_lsn`.
        assert_eq!(fell_back, usize::from(at > 1), "{at}");
        assert_eq!(
            get_document(&mut conn, &next.app_kind, &next.local_id).unwrap(),
            Some(next),
            "{at}"
        );
    }
}

#[test]
fn touching_a_document_honors_the_recovery_and_purge_fences() {
    let mut conn = open_migrated_db();
    let recovered = DocumentRecord {
        recovery_generation: 2,
        ..document()
    };
    assert!(upsert_document(&mut conn, &recovered).unwrap());
    let stale = DocumentRecord {
        recovery_generation: 1,
        updated_at: "2026-01-02".to_owned(),
        ..recovered.clone()
    };
    assert!(!touch_or_upsert_document(&mut conn, &stale).unwrap());
    let stored = |conn: &mut NativeSqliteConnection| {
        get_document(conn, &recovered.app_kind, &recovered.local_id)
            .unwrap()
            .unwrap()
    };
    assert_eq!(stored(&mut conn), recovered);

    let purged = DocumentRecord {
        sync_failure: DocumentSyncFailure::RemotelyPurged {
            message: "gone".to_owned(),
            attempted_at: "2026-01-02".to_owned(),
        },
        ..recovered.clone()
    };
    assert!(upsert_document(&mut conn, &purged).unwrap());
    let next = DocumentRecord {
        updated_at: "2026-01-03".to_owned(),
        ..recovered.clone()
    };
    assert!(touch_or_upsert_document(&mut conn, &next).unwrap());
    assert_eq!(
        stored(&mut conn),
        DocumentRecord {
            updated_at: next.updated_at,
            ..purged
        }
    );
}
