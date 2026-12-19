#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! `replace_document_calendar` rewrites only the items that changed. These
//! tests hold what it leaves stored, and indexed, to a full rewrite.

use tearleads_client::ports::{SqlQuery, SqlQueryResult, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::calendar::{
    DocumentCalendarIndexEntry, DocumentCalendarItem, delete_document_calendar,
    replace_document_calendar,
};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

const DOC: &str = "cal-doc";
const FTS: [&str; 2] = [
    "document_calendar_items_fts_word",
    "document_calendar_items_fts_trigram",
];

fn open() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn query(conn: &mut NativeSqliteConnection, sql: &str) -> SqlQueryResult {
    conn.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings: Vec::new(),
    })
    .unwrap()
}

fn text(row: &SqlRow, column: &str) -> String {
    match row.columns.get(column) {
        Some(SqlValue::Text(value)) => Some(value.clone()),
        _ => None,
    }
    .unwrap()
}

fn integer(row: &SqlRow, column: &str) -> i64 {
    match row.columns.get(column) {
        Some(SqlValue::Integer(value)) => Some(*value),
        _ => None,
    }
    .unwrap()
}

fn index(version: &str) -> DocumentCalendarIndexEntry {
    DocumentCalendarIndexEntry {
        local_id: DOC.to_owned(),
        index_version: 1,
        snapshot_end_version: version.to_owned(),
        is_calendar_source: true,
        calendar_color: Some("teal".to_owned()),
        calendar_description: None,
        calendar_time_zone: Some("UTC".to_owned()),
    }
}

fn item(local_id: &str, key: &str, title: &str) -> DocumentCalendarItem {
    DocumentCalendarItem {
        local_id: local_id.to_owned(),
        item_key: key.to_owned(),
        category: "event".to_owned(),
        title: title.to_owned(),
        all_day: false,
        start_date: "2026-06-10".to_owned(),
        start_time: Some("10:00".to_owned()),
        end_date: "2026-06-10".to_owned(),
        end_time: Some("11:00".to_owned()),
        time_zone: Some("UTC".to_owned()),
        location: format!("Room {key}"),
        notes: format!("Notes for {title}"),
        repeat: String::new(),
        repeat_interval: 1,
        repeat_until: None,
        exdates: String::new(),
        row_id: Some(key.to_owned()),
    }
}

/// Every stored item column but the rowid, and the index row, in a fixed order.
fn stored(conn: &mut NativeSqliteConnection) -> Vec<Vec<SqlValue>> {
    let columns = [
        "local_id",
        "item_key",
        "category",
        "title",
        "all_day",
        "start_date",
        "start_time",
        "end_date",
        "end_time",
        "time_zone",
        "location",
        "notes",
        "repeat",
        "repeat_interval",
        "repeat_until",
        "exdates",
        "row_id",
    ];
    let mut out: Vec<Vec<SqlValue>> = query(
        conn,
        &format!(
            r#"SELECT {} FROM "document_calendar_items" ORDER BY local_id, item_key"#,
            columns.join(", ")
        ),
    )
    .rows
    .iter()
    .map(|row| {
        columns
            .iter()
            .map(|column| row.columns.get(column).cloned().unwrap())
            .collect()
    })
    .collect();
    let index_columns = [
        "local_id",
        "index_version",
        "snapshot_end_version",
        "is_calendar_source",
        "calendar_color",
        "calendar_description",
        "calendar_time_zone",
    ];
    for row in &query(
        conn,
        r#"SELECT * FROM "document_calendar_index" ORDER BY local_id"#,
    )
    .rows
    {
        out.push(
            index_columns
                .iter()
                .map(|column| row.columns.get(column).cloned().unwrap())
                .collect(),
        );
    }
    out
}

fn rowids(conn: &mut NativeSqliteConnection) -> Vec<(String, i64)> {
    query(
        conn,
        r#"SELECT item_key, calendar_item_rowid FROM "document_calendar_items"
           WHERE local_id = 'cal-doc' ORDER BY item_key"#,
    )
    .rows
    .iter()
    .map(|row| (text(row, "item_key"), integer(row, "calendar_item_rowid")))
    .collect()
}

/// The item keys each index returns for `term`, and both indexes agree with
/// the rows they index.
fn matches(conn: &mut NativeSqliteConnection, term: &str) -> Vec<Vec<String>> {
    FTS.iter()
        .map(|fts| {
            query(
                conn,
                &format!(r#"INSERT INTO "{fts}" ("{fts}") VALUES ('integrity-check')"#),
            );
            let mut keys: Vec<String> = query(
                conn,
                &format!(
                    r#"SELECT i.local_id || '/' || i.item_key AS hit
                       FROM "{fts}" f JOIN "document_calendar_items" i
                         ON i.calendar_item_rowid = f.rowid
                       WHERE "{fts}" MATCH '"{term}"'"#
                ),
            )
            .rows
            .iter()
            .map(|row| text(row, "hit"))
            .collect();
            keys.sort();
            keys
        })
        .collect()
}

/// How many entries each index holds for `term`, whether or not a row is left
/// for them to point at.
fn indexed(conn: &mut NativeSqliteConnection, term: &str) -> [usize; 2] {
    FTS.map(|fts| {
        query(
            conn,
            &format!(r#"SELECT rowid FROM "{fts}" WHERE "{fts}" MATCH '"{term}"'"#),
        )
        .rows
        .len()
    })
}

fn both(hits: &[&str]) -> Vec<Vec<String>> {
    let hits: Vec<String> = hits.iter().map(|hit| (*hit).to_owned()).collect();
    vec![hits.clone(), hits]
}

/// Another document's calendar, which no rewrite of `DOC` may touch.
fn seed_neighbour(conn: &mut NativeSqliteConnection) {
    let neighbour = DocumentCalendarIndexEntry {
        local_id: "other-doc".to_owned(),
        ..index("vv-other")
    };
    replace_document_calendar(
        conn,
        &neighbour,
        &[
            item("other-doc", "a", "Alpha Standup"),
            item("other-doc", "z", "Zulu Offsite"),
        ],
    )
    .unwrap();
}

#[test]
fn a_replace_leaves_what_a_full_rewrite_leaves() {
    let first = [
        item(DOC, "a", "Alpha Standup"),
        item(DOC, "b", "Bravo Review"),
        item(DOC, "c", "Charlie Retro"),
        item(DOC, "d", "Delta Planning"),
    ];
    let second = [
        item(DOC, "e", "Echo Kickoff"),
        item(DOC, "a", "Alpha Standup"),
        item(DOC, "b", "Bravo Postmortem"),
        item(DOC, "d", "Delta Planning"),
    ];

    let mut conn = open();
    seed_neighbour(&mut conn);
    replace_document_calendar(&mut conn, &index("vv-1"), &first).unwrap();
    let before = rowids(&mut conn);
    replace_document_calendar(&mut conn, &index("vv-2"), &second).unwrap();

    // The reference: the same end state written from nothing.
    let mut reference = open();
    seed_neighbour(&mut reference);
    replace_document_calendar(&mut reference, &index("vv-1"), &first).unwrap();
    delete_document_calendar(&mut reference, DOC).unwrap();
    replace_document_calendar(&mut reference, &index("vv-2"), &second).unwrap();

    assert_eq!(stored(&mut conn), stored(&mut reference));
    for term in [
        "Alpha",
        "Bravo",
        "Review",
        "Postmortem",
        "Charlie",
        "Delta",
        "Echo",
        "Zulu",
        "Room",
    ] {
        assert_eq!(
            matches(&mut conn, term),
            matches(&mut reference, term),
            "{term}"
        );
    }
    assert_eq!(matches(&mut conn, "Review"), both(&[]));
    assert_eq!(matches(&mut conn, "Charlie"), both(&[]));
    assert_eq!(matches(&mut conn, "Postmortem"), both(&["cal-doc/b"]));
    assert_eq!(matches(&mut conn, "Echo"), both(&["cal-doc/e"]));
    assert_eq!(
        matches(&mut conn, "Alpha"),
        both(&["cal-doc/a", "other-doc/a"])
    );

    // Unchanged items keep their rows; the changed one is a new row.
    let after = rowids(&mut conn);
    let rowid = |rows: &[(String, i64)], key: &str| {
        rows.iter()
            .find(|(item_key, _)| item_key == key)
            .map(|(_, rowid)| *rowid)
    };
    for key in ["a", "d"] {
        assert_eq!(rowid(&after, key), rowid(&before, key), "{key}");
    }
    assert_ne!(rowid(&after, "b"), rowid(&before, "b"));
    assert_eq!(rowid(&after, "c"), None);
    assert!(rowid(&after, "e").is_some());

    // A kept item is indexed once: when it goes, so does its only entry.
    let third = [item(DOC, "e", "Echo Kickoff")];
    replace_document_calendar(&mut conn, &index("vv-3"), &third).unwrap();
    delete_document_calendar(&mut reference, DOC).unwrap();
    replace_document_calendar(&mut reference, &index("vv-3"), &third).unwrap();
    assert_eq!(stored(&mut conn), stored(&mut reference));
    for term in ["Alpha", "Delta", "Echo", "Room"] {
        assert_eq!(
            indexed(&mut conn, term),
            indexed(&mut reference, term),
            "{term}"
        );
    }
    assert_eq!(indexed(&mut conn, "Delta"), [0, 0]);
    assert_eq!(indexed(&mut conn, "Alpha"), [1, 1]);
}

#[test]
fn a_change_to_any_one_column_is_written() {
    let base = item(DOC, "a", "Alpha Standup");
    let changed: Vec<DocumentCalendarItem> = vec![
        DocumentCalendarItem {
            category: "todo_due".to_owned(),
            ..base.clone()
        },
        DocumentCalendarItem {
            title: "Alpha Standup!".to_owned(),
            ..base.clone()
        },
        DocumentCalendarItem {
            all_day: true,
            ..base.clone()
        },
        DocumentCalendarItem {
            start_date: "2026-06-11".to_owned(),
            ..base.clone()
        },
        DocumentCalendarItem {
            start_time: None,
            ..base.clone()
        },
        DocumentCalendarItem {
            end_date: "2026-06-12".to_owned(),
            ..base.clone()
        },
        DocumentCalendarItem {
            end_time: Some("11:30".to_owned()),
            ..base.clone()
        },
        DocumentCalendarItem {
            time_zone: None,
            ..base.clone()
        },
        DocumentCalendarItem {
            location: "Room B".to_owned(),
            ..base.clone()
        },
        DocumentCalendarItem {
            notes: String::new(),
            ..base.clone()
        },
        DocumentCalendarItem {
            repeat: "weekly".to_owned(),
            ..base.clone()
        },
        DocumentCalendarItem {
            repeat_interval: 2,
            ..base.clone()
        },
        DocumentCalendarItem {
            repeat_until: Some("2026-12-31".to_owned()),
            ..base.clone()
        },
        DocumentCalendarItem {
            exdates: "2026-06-17".to_owned(),
            ..base.clone()
        },
        DocumentCalendarItem {
            row_id: None,
            ..base.clone()
        },
    ];
    for next in changed {
        let mut conn = open();
        replace_document_calendar(&mut conn, &index("vv-1"), std::slice::from_ref(&base)).unwrap();
        replace_document_calendar(&mut conn, &index("vv-2"), std::slice::from_ref(&next)).unwrap();

        let mut reference = open();
        replace_document_calendar(&mut reference, &index("vv-2"), std::slice::from_ref(&next))
            .unwrap();
        assert_eq!(stored(&mut conn), stored(&mut reference), "{next:?}");
        for term in ["Alpha", "Room", "Notes"] {
            assert_eq!(
                matches(&mut conn, term),
                matches(&mut reference, term),
                "{term} for {next:?}"
            );
        }
    }
}

#[test]
fn a_replace_that_changes_nothing_writes_only_the_index_row() {
    let items = [
        item(DOC, "a", "Alpha Standup"),
        item(DOC, "b", "Bravo Review"),
    ];
    let mut conn = open();
    replace_document_calendar(&mut conn, &index("vv-1"), &items).unwrap();
    let before = rowids(&mut conn);
    let changes = |conn: &mut NativeSqliteConnection| {
        integer(&query(conn, "SELECT total_changes() AS n").rows[0], "n")
    };
    let written = changes(&mut conn);
    replace_document_calendar(&mut conn, &index("vv-2"), &items).unwrap();
    assert_eq!(changes(&mut conn) - written, 1);
    assert_eq!(rowids(&mut conn), before);
    assert_eq!(
        query(
            &mut conn,
            r#"SELECT 1 FROM "document_calendar_index"
               WHERE local_id = 'cal-doc' AND snapshot_end_version = 'vv-2'"#
        )
        .rows
        .len(),
        1
    );
    assert_eq!(matches(&mut conn, "Bravo"), both(&["cal-doc/b"]));
}

#[test]
fn two_items_with_one_key_are_refused_and_nothing_changes() {
    let items = [
        item(DOC, "a", "Alpha Standup"),
        item(DOC, "b", "Bravo Review"),
    ];
    let mut conn = open();
    replace_document_calendar(&mut conn, &index("vv-1"), &items).unwrap();
    let before = stored(&mut conn);
    let clash = [
        item(DOC, "a", "Alpha Standup"),
        item(DOC, "a", "Alpha Standup"),
        item(DOC, "c", "Charlie Retro"),
    ];
    assert!(replace_document_calendar(&mut conn, &index("vv-2"), &clash).is_err());
    assert_eq!(stored(&mut conn), before);
    assert_eq!(matches(&mut conn, "Bravo"), both(&["cal-doc/b"]));
    assert_eq!(matches(&mut conn, "Charlie"), both(&[]));
}

#[test]
fn deleting_a_calendar_removes_its_rows_and_only_its_rows() {
    let mut conn = open();
    seed_neighbour(&mut conn);
    replace_document_calendar(
        &mut conn,
        &index("vv-1"),
        &[
            item(DOC, "a", "Alpha Standup"),
            item(DOC, "b", "Bravo Review"),
        ],
    )
    .unwrap();
    delete_document_calendar(&mut conn, DOC).unwrap();

    let mut reference = open();
    seed_neighbour(&mut reference);
    assert_eq!(stored(&mut conn), stored(&mut reference));
    assert_eq!(matches(&mut conn, "Alpha"), both(&["other-doc/a"]));
    assert_eq!(matches(&mut conn, "Bravo"), both(&[]));
    // Deleting what is not there is not an error.
    delete_document_calendar(&mut conn, DOC).unwrap();
    assert_eq!(stored(&mut conn), stored(&mut reference));
}
