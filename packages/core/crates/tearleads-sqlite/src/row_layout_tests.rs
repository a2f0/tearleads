#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::SqlValue;

use crate::NativeSqliteConnection;
use crate::stmt_cache_tests::{run, text};
use crate::test_support::query;

#[test]
fn rows_share_their_column_names_within_and_across_executions() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    query(&mut conn, "CREATE TABLE t (b TEXT, a INTEGER)");
    query(
        &mut conn,
        "INSERT INTO t VALUES ('x', 1), ('y', 2), ('z', 3)",
    );

    let select = "SELECT b, a FROM t WHERE a >= ? ORDER BY a";
    let first = run(&mut conn, select, vec![SqlValue::Integer(1)]).unwrap();
    assert_eq!(first.rows.len(), 3);
    assert!(
        first.rows[0]
            .columns
            .shares_names_with(&first.rows[2].columns)
    );
    assert_eq!(first.rows[2].columns.get("b"), Some(&text("z")));
    assert_eq!(first.rows[2].columns.get("a"), Some(&SqlValue::Integer(3)));
    // Names read in ascending order, whatever the result order.
    assert_eq!(first.rows[0].columns.keys().collect::<Vec<_>>(), ["a", "b"]);

    // The cached statement keeps its names for the next execution.
    let second = run(&mut conn, select, vec![SqlValue::Integer(3)]).unwrap();
    assert_eq!(second.rows.len(), 1);
    assert!(
        second.rows[0]
            .columns
            .shares_names_with(&first.rows[0].columns)
    );
    assert_eq!(second.rows[0], first.rows[2]);

    // A statement that is not cached still shares names within one result.
    let uncached = "SELECT b, a FROM t ORDER BY a; -- not cached";
    let third = query(&mut conn, uncached);
    assert!(!conn.stmt_cache.contains(uncached));
    assert!(
        third.rows[0]
            .columns
            .shares_names_with(&third.rows[1].columns)
    );
    assert!(
        !third.rows[0]
            .columns
            .shares_names_with(&first.rows[0].columns)
    );
    assert_eq!(third.rows, first.rows);
}

#[test]
fn kept_names_are_read_again_when_sqlite_compiles_the_statement_again() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    query(&mut conn, "CREATE TABLE t (a INTEGER, b TEXT)");
    query(&mut conn, "INSERT INTO t VALUES (1, 'one')");
    let select = "SELECT * FROM t";
    let before = query(&mut conn, select);
    assert_eq!(
        before.rows[0].columns.keys().collect::<Vec<_>>(),
        ["a", "b"]
    );

    // A rename changes the names and nothing else about the result.
    query(&mut conn, "ALTER TABLE t RENAME COLUMN b TO label");
    let renamed = query(&mut conn, select);
    assert_eq!(
        renamed.rows[0].columns.keys().collect::<Vec<_>>(),
        ["a", "label"]
    );
    assert_eq!(renamed.rows[0].columns.get("label"), Some(&text("one")));
    assert_eq!(renamed.rows[0].columns.get("b"), None);
    assert!(
        !renamed.rows[0]
            .columns
            .shares_names_with(&before.rows[0].columns)
    );

    // With no schema change in between, the new names are kept in turn.
    let again = query(&mut conn, select);
    assert!(
        again.rows[0]
            .columns
            .shares_names_with(&renamed.rows[0].columns)
    );

    // SQLite may compile the statement again during an execution that
    // returns no row, so that nothing reads the names then. The next
    // execution with a row must still see that the kept names are old.
    let filtered = "SELECT * FROM t WHERE a = ?";
    let seen = run(&mut conn, filtered, vec![SqlValue::Integer(1)]).unwrap();
    assert_eq!(
        seen.rows[0].columns.keys().collect::<Vec<_>>(),
        ["a", "label"]
    );
    query(&mut conn, "ALTER TABLE t RENAME COLUMN label TO title");
    let none = run(&mut conn, filtered, vec![SqlValue::Integer(2)]).unwrap();
    assert_eq!(none.rows.len(), 0);
    let found = run(&mut conn, filtered, vec![SqlValue::Integer(1)]).unwrap();
    assert_eq!(
        found.rows[0].columns.keys().collect::<Vec<_>>(),
        ["a", "title"]
    );
    assert_eq!(found.rows[0].columns.get("title"), Some(&text("one")));
}

#[test]
fn equally_named_columns_keep_the_last_value() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let result = query(&mut conn, "SELECT 1 AS v, 'kept' AS v, 3 AS a, NULL AS v2");
    let columns = &result.rows[0].columns;
    assert_eq!(columns.len(), 3);
    assert_eq!(columns.keys().collect::<Vec<_>>(), ["a", "v", "v2"]);
    assert_eq!(columns.get("v"), Some(&text("kept")));
    assert_eq!(columns.get("a"), Some(&SqlValue::Integer(3)));
    assert_eq!(columns.get("v2"), Some(&SqlValue::Null));
    assert_eq!(columns.get("missing"), None);
}
