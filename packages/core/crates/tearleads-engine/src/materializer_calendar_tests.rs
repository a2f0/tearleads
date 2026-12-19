#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! The calendar projection rewrites only the items that changed. These tests
//! hold the materializer to what it stored when it rewrote them all.

use std::collections::BTreeMap;

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringMap;
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::create_document;
use crate::crdt::document_shape::{
    DocumentRowAttribution, initialize_document_kind, set_document_text, upsert_document_row,
    write_structured_fields,
};
use crate::materializer::{
    DocumentMaterializationInput, DocumentMaterializationSummary, ProjectionSliceChanges,
    materialize_document_projections,
};

const DOC: &str = "doc-1";
const SECONDARY_TABLES: [&str; 3] = [
    "document_calendar_index",
    "document_calendar_items",
    "contact_projection",
];
const CALENDAR_FTS: [&str; 2] = [
    "document_calendar_items_fts_word",
    "document_calendar_items_fts_trigram",
];

/// Records every statement on its way to the database.
struct Recording<'a> {
    inner: &'a mut NativeSqliteConnection,
    statements: Vec<String>,
}

impl StoragePort for Recording<'_> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.statements.push(query.sql.clone());
        self.inner.exec(query)
    }

    fn exec_many(&mut self, sql: &str, bindings_batch: &[Vec<SqlValue>]) -> Result<u64, PortError> {
        self.statements.push(sql.to_owned());
        self.inner.exec_many(sql, bindings_batch)
    }
}

fn open() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn note(text: &str) -> loro::LoroDoc {
    let doc = create_document(b"mat-note").unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, text).unwrap();
    doc
}

fn contact(body: &str, birthday: &str) -> loro::LoroDoc {
    let doc = create_document(b"mat-contact").unwrap();
    initialize_document_kind(&doc, "contact").unwrap();
    let mut patch = StringMap::new();
    patch.insert("firstName".to_owned(), Some("Grace".to_owned()));
    patch.insert("birthday".to_owned(), Some(birthday.to_owned()));
    write_structured_fields(&doc, &patch).unwrap();
    set_document_text(&doc, body).unwrap();
    doc
}

fn calendar() -> loro::LoroDoc {
    let doc = create_document(b"mat-calendar").unwrap();
    initialize_document_kind(&doc, "calendar").unwrap();
    let mut patch = StringMap::new();
    patch.insert("calendarName".to_owned(), Some("Releases".to_owned()));
    write_structured_fields(&doc, &patch).unwrap();
    let mut row = BTreeMap::new();
    row.insert("title".to_owned(), "Cutover".to_owned());
    row.insert("startDate".to_owned(), "2026-07-10".to_owned());
    upsert_document_row(
        &doc,
        "ev-1",
        &row,
        &DocumentRowAttribution {
            user_id: "u1".to_owned(),
            at: "2026-01-01T00:00:00Z".to_owned(),
        },
    )
    .unwrap();
    doc
}

fn materialize<S: StoragePort>(
    storage: &mut S,
    doc: &loro::LoroDoc,
) -> DocumentMaterializationSummary {
    materialize_document_projections(
        storage,
        doc,
        &DocumentMaterializationInput {
            local_id: DOC,
            document_id: None,
            container_id: Some("ctr-1"),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: "2026-01-05T00:00:00Z",
        },
    )
    .unwrap()
}

fn count(conn: &mut NativeSqliteConnection, table: &str) -> usize {
    conn.exec(&SqlQuery {
        sql: format!(r#"SELECT 1 FROM "{table}" WHERE local_id = ?1"#),
        bindings: vec![SqlValue::Text(DOC.to_owned())],
    })
    .unwrap()
    .rows
    .len()
}

/// The rows of every secondary table for [`DOC`]: index, items, contact.
fn secondary_rows(conn: &mut NativeSqliteConnection) -> [usize; 3] {
    SECONDARY_TABLES.map(|table| count(conn, table))
}

/// Both FTS5 tables agree with the item rows.
fn assert_calendar_fts_intact(conn: &mut NativeSqliteConnection) {
    for fts in CALENDAR_FTS {
        conn.exec(&SqlQuery {
            sql: format!(r#"INSERT INTO "{fts}" ("{fts}") VALUES ('integrity-check')"#),
            bindings: Vec::new(),
        })
        .unwrap();
    }
}

/// How many entries each FTS5 table holds for `term`.
fn indexed(conn: &mut NativeSqliteConnection, term: &str) -> [usize; 2] {
    CALENDAR_FTS.map(|fts| {
        conn.exec(&SqlQuery {
            sql: format!(r#"SELECT rowid FROM "{fts}" WHERE "{fts}" MATCH '"{term}"'"#),
            bindings: Vec::new(),
        })
        .unwrap()
        .rows
        .len()
    })
}

#[test]
fn a_document_that_becomes_a_note_loses_its_calendar_and_contact_rows() {
    // A calendar: an index row marked as a source, and an item.
    let mut conn = open();
    let _ = materialize(&mut conn, &calendar());
    assert_eq!(secondary_rows(&mut conn), [1, 1, 0]);
    assert_eq!(indexed(&mut conn, "Cutover"), [1, 1]);
    let summary = materialize(&mut conn, &note("Now a note"));
    assert_eq!(secondary_rows(&mut conn), [0, 0, 0]);
    assert_eq!(
        summary.slice_changes,
        ProjectionSliceChanges {
            calendar: true,
            contact: false
        }
    );
    assert_calendar_fts_intact(&mut conn);
    assert_eq!(indexed(&mut conn, "Cutover"), [0, 0]);
    // Settled: the next materialization reports no change.
    let summary = materialize(&mut conn, &note("Still a note"));
    assert_eq!(summary.slice_changes, ProjectionSliceChanges::default());

    // A contact: a contact row, and a birthday in the calendar.
    let mut conn = open();
    let _ = materialize(&mut conn, &contact("Pioneer", "1906-12-09"));
    assert_eq!(secondary_rows(&mut conn), [1, 1, 1]);
    let summary = materialize(&mut conn, &note("Now a note"));
    assert_eq!(secondary_rows(&mut conn), [0, 0, 0]);
    assert_eq!(
        summary.slice_changes,
        ProjectionSliceChanges {
            calendar: true,
            contact: true
        }
    );

    // Only an index row, not a source and with no items: it shows in no
    // calendar, and is still removed.
    let mut conn = open();
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_calendar_index"
                  (local_id, index_version, snapshot_end_version, is_calendar_source)
                VALUES (?1, 1, 'vv', 0)"#
            .to_owned(),
        bindings: vec![SqlValue::Text(DOC.to_owned())],
    })
    .unwrap();
    assert_eq!(secondary_rows(&mut conn), [1, 0, 0]);
    let summary = materialize(&mut conn, &note("A note"));
    assert_eq!(secondary_rows(&mut conn), [0, 0, 0]);
    assert_eq!(summary.slice_changes, ProjectionSliceChanges::default());
}

#[test]
fn an_edit_that_leaves_a_calendar_item_alone_does_not_rewrite_it() {
    /// The statements of one materialization that write calendar items or
    /// their FTS5 entries.
    fn item_writes(conn: &mut NativeSqliteConnection, doc: &loro::LoroDoc) -> Vec<String> {
        let mut recording = Recording {
            inner: conn,
            statements: Vec::new(),
        };
        let summary = materialize(&mut recording, doc);
        assert_eq!(summary.calendar_item_count, 1);
        assert!(summary.slice_changes.calendar);
        recording
            .statements
            .into_iter()
            .filter(|sql| {
                sql.contains("document_calendar_items") && !sql.trim_start().starts_with("SELECT")
            })
            .collect()
    }
    let start_date = |conn: &mut NativeSqliteConnection| {
        let rows = conn
            .exec(&SqlQuery {
                sql: r#"SELECT start_date FROM "document_calendar_items" WHERE local_id = ?1"#
                    .to_owned(),
                bindings: vec![SqlValue::Text(DOC.to_owned())],
            })
            .unwrap()
            .rows;
        assert_eq!(rows.len(), 1);
        rows[0].columns.get("start_date").cloned()
    };
    let mut conn = open();
    assert_ne!(
        item_writes(&mut conn, &contact("Pioneer", "1906-12-09")),
        Vec::<String>::new()
    );
    let first = start_date(&mut conn);

    // The body changes: the birthday item is left as it is.
    assert_eq!(
        item_writes(&mut conn, &contact("Compiler pioneer", "1906-12-09")),
        Vec::<String>::new()
    );
    assert_eq!(start_date(&mut conn), first);

    // The birthday changes: the item and both its FTS5 entries are replaced.
    let writes = item_writes(&mut conn, &contact("Compiler pioneer", "1906-12-10"));
    assert_eq!(writes.len(), 6, "{writes:?}");
    assert_ne!(start_date(&mut conn), first);
    assert_calendar_fts_intact(&mut conn);
}
