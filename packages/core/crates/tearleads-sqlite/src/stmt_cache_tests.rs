#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::fs;

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};

use crate::stmt_cache::{MAX_CACHED_SQL_BYTES, STATEMENT_CACHE_CAPACITY};
use crate::test_support::{query, temp_dir};
use crate::{NativeSqliteConnection, NativeSqliteError, RowMode, ffi};

pub(crate) fn run(
    conn: &mut NativeSqliteConnection,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<SqlQueryResult, PortError> {
    conn.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })
}

fn column_names(result: &SqlQueryResult) -> Vec<String> {
    result.rows[0].columns.keys().cloned().collect()
}

fn count(conn: &mut NativeSqliteConnection, table: &str) -> SqlValue {
    let result = query(conn, &format!("SELECT count(*) AS n FROM {table}"));
    result.rows[0].columns.get("n").cloned().unwrap()
}

pub(crate) fn text(value: &str) -> SqlValue {
    SqlValue::Text(value.to_owned())
}

#[test]
fn reused_statement_keeps_no_binding_from_its_last_use() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let sql = "SELECT ?1 AS a, ?2 AS b";
    let first = run(&mut conn, sql, vec![SqlValue::Integer(1), text("secret")]).unwrap();
    assert_eq!(first.rows[0].columns.get("b"), Some(&text("secret")));
    assert!(conn.stmt_cache.contains(sql));
    assert_eq!(conn.stmt_cache.len(), 1);

    // Binding fewer values than the statement has parameters leaves the rest
    // NULL, so a value left over from the first use would show up here.
    let second = run(&mut conn, sql, vec![SqlValue::Integer(2)]).unwrap();
    assert_eq!(second.rows[0].columns.get("a"), Some(&SqlValue::Integer(2)));
    assert_eq!(second.rows[0].columns.get("b"), Some(&SqlValue::Null));
    assert_eq!(conn.stmt_cache.len(), 1);

    // The JSON surface shares the same cached statement and the same rule.
    let json_rows = conn
        .exec_json(sql, Some(&json!([3])), RowMode::Array)
        .unwrap();
    assert_eq!(json_rows, vec![json!([3, null])]);
    let named = "SELECT :a AS a, :b AS b";
    let both = conn
        .exec_json(
            named,
            Some(&json!({ "a": 1, "b": "secret" })),
            RowMode::Object,
        )
        .unwrap();
    assert_eq!(both, vec![json!({ "a": 1, "b": "secret" })]);
    let one = conn
        .exec_json(named, Some(&json!({ "a": 2 })), RowMode::Object)
        .unwrap();
    assert_eq!(one, vec![json!({ "a": 2, "b": null })]);
    assert_eq!(conn.stmt_cache.len(), 2);
}

#[test]
fn only_single_query_dml_and_transaction_statements_are_cached() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    query(&mut conn, "CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT)");
    query(&mut conn, "PRAGMA user_version = 7");
    query(&mut conn, "CREATE INDEX t_b ON t (b)");
    assert_eq!(conn.stmt_cache.len(), 0);

    // `exec` runs the first statement of several and ignores the rest; such
    // SQL is never cached under its text.
    let multi = "INSERT INTO t (b) VALUES ('x'); INSERT INTO t (b) VALUES ('y')";
    assert_eq!(query(&mut conn, multi).rows_affected, 1);
    assert_eq!(query(&mut conn, multi).rows_affected, 1);
    assert_eq!(count(&mut conn, "t"), SqlValue::Integer(2));
    assert!(!conn.stmt_cache.contains(multi));
    // A comment after the semicolon is "the rest" too: allowed, also by
    // `exec_many`, and not cached.
    let commented = "SELECT a FROM t; -- trailing note";
    assert_eq!(query(&mut conn, commented).rows.len(), 2);
    assert_eq!(conn.exec_many(commented, &[Vec::new()]).unwrap(), 0);
    assert!(!conn.stmt_cache.contains(commented));
    let empty = "  -- nothing to run";
    assert_eq!(query(&mut conn, empty), SqlQueryResult::default());
    assert!(!conn.stmt_cache.contains(empty));

    let many_err = conn.exec_many(multi, &[Vec::new()]).unwrap_err();
    assert_eq!(
        many_err,
        PortError::InvalidInput("exec_many requires a single SQL statement.".to_owned())
    );
    assert!(!conn.stmt_cache.contains(multi));

    // Trailing semicolons and whitespace are still one statement.
    let trailing = "SELECT b FROM t ORDER BY a ;\n";
    assert_eq!(query(&mut conn, trailing).rows.len(), 2);
    assert!(conn.stmt_cache.contains(trailing));

    let oversized = format!("SELECT '{}' AS v", "x".repeat(MAX_CACHED_SQL_BYTES));
    assert_eq!(query(&mut conn, &oversized).rows.len(), 1);
    assert!(!conn.stmt_cache.contains(&oversized));

    // The JSON surface caches a lone statement and nothing of a script.
    let script = "SELECT 1; SELECT 2";
    let rows = conn.exec_json(script, None, RowMode::Array).unwrap();
    assert_eq!(rows, vec![json!([1]), json!([2])]);
    assert!(!conn.stmt_cache.contains(script));
    assert!(!conn.stmt_cache.contains("SELECT 1"));
    let lone = "SELECT 41 + 1 AS n";
    for _ in 0..2 {
        let rows = conn.exec_json(lone, None, RowMode::Object).unwrap();
        assert_eq!(rows, vec![json!({ "n": 42 })]);
    }
    assert!(conn.stmt_cache.contains(lone));
    conn.exec_json("PRAGMA user_version = 8", None, RowMode::Array)
        .unwrap();
    assert!(!conn.stmt_cache.contains("PRAGMA user_version = 8"));
}

#[test]
fn cache_is_bounded_and_evicts_the_least_recently_used_statement() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let sql_for = |n: usize| format!("SELECT {n} AS n");
    for n in 0..STATEMENT_CACHE_CAPACITY {
        query(&mut conn, &sql_for(n));
    }
    assert_eq!(conn.stmt_cache.len(), STATEMENT_CACHE_CAPACITY);

    // Touch the oldest statement, then overflow the cache by ten.
    query(&mut conn, &sql_for(0));
    for n in STATEMENT_CACHE_CAPACITY..STATEMENT_CACHE_CAPACITY + 10 {
        query(&mut conn, &sql_for(n));
    }
    assert_eq!(conn.stmt_cache.len(), STATEMENT_CACHE_CAPACITY);
    assert!(conn.stmt_cache.contains(&sql_for(0)));
    for n in 1..=10 {
        assert!(!conn.stmt_cache.contains(&sql_for(n)), "{n}");
    }
    assert!(conn.stmt_cache.contains(&sql_for(11)));

    // An evicted statement is simply prepared again.
    let again = query(&mut conn, &sql_for(1));
    assert_eq!(again.rows[0].columns.get("n"), Some(&SqlValue::Integer(1)));
}

#[test]
fn cached_statements_follow_schema_changes() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    query(&mut conn, "CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT)");
    query(&mut conn, "INSERT INTO t (a, b) VALUES (1, 'one')");
    let select = "SELECT * FROM t ORDER BY a";
    assert_eq!(column_names(&query(&mut conn, select)), ["a", "b"]);
    assert!(conn.stmt_cache.contains(select));

    // ALTER: the cached statement is re-prepared by SQLite on its next step
    // and reports the new column, on both surfaces.
    query(&mut conn, "ALTER TABLE t ADD COLUMN c TEXT DEFAULT 'new'");
    let altered = query(&mut conn, select);
    assert_eq!(column_names(&altered), ["a", "b", "c"]);
    assert_eq!(altered.rows[0].columns.get("c"), Some(&text("new")));
    assert!(conn.stmt_cache.contains(select));
    query(&mut conn, "ALTER TABLE t ADD COLUMN d INTEGER DEFAULT 4");
    assert_eq!(
        conn.exec_json(select, None, RowMode::Array).unwrap(),
        vec![json!([1, "one", "new", 4])]
    );
    assert_eq!(
        conn.exec_json(select, None, RowMode::Object).unwrap(),
        vec![json!({ "a": 1, "b": "one", "c": "new", "d": 4 })]
    );

    // CREATE: an unrelated schema change also invalidates the compiled
    // statement, and a new index is used without a new prepare.
    let insert = "INSERT INTO t (a, b) VALUES (?, ?)";
    run(&mut conn, insert, vec![SqlValue::Integer(2), text("two")]).unwrap();
    query(&mut conn, "CREATE UNIQUE INDEX t_b ON t (b)");
    let duplicate = run(&mut conn, insert, vec![SqlValue::Integer(3), text("two")]);
    assert!(matches!(duplicate, Err(PortError::Io(msg)) if msg.contains("UNIQUE")));
    assert!(!conn.stmt_cache.contains(insert));
    assert_eq!(query(&mut conn, select).rows.len(), 2);

    // A statement that wrote nothing can start to write: an INSERT into a view
    // whose trigger only reads, once the view is replaced by a table. Its
    // row count must follow, although it was compiled as read-only.
    query(&mut conn, "CREATE VIEW sink AS SELECT 1 AS v");
    query(
        &mut conn,
        "CREATE TRIGGER sink_insert INSTEAD OF INSERT ON sink BEGIN SELECT 1; END",
    );
    let into_sink = "INSERT INTO sink (v) VALUES (?)";
    let two = vec![vec![SqlValue::Integer(1)], vec![SqlValue::Integer(2)]];
    assert_eq!(conn.exec_many(into_sink, &two).unwrap(), 0);
    assert!(conn.stmt_cache.contains(into_sink));
    query(&mut conn, "DROP VIEW sink");
    query(&mut conn, "CREATE TABLE sink (v INTEGER)");
    assert_eq!(conn.exec_many(into_sink, &two).unwrap(), 2);
    assert_eq!(count(&mut conn, "sink"), SqlValue::Integer(2));

    // DROP: the cached statement fails cleanly and leaves the cache.
    query(&mut conn, "DROP TABLE t");
    let dropped = run(&mut conn, select, Vec::new());
    assert!(matches!(dropped, Err(PortError::Io(msg)) if msg.contains("no such table")));
    assert!(!conn.stmt_cache.contains(select));

    // A table of the same name and another shape is read correctly.
    query(&mut conn, "CREATE TABLE t (z TEXT, a INTEGER)");
    query(&mut conn, "INSERT INTO t (z, a) VALUES ('zed', 9)");
    let recreated = query(&mut conn, select);
    assert_eq!(column_names(&recreated), ["a", "z"]);
    assert_eq!(recreated.rows[0].columns.get("z"), Some(&text("zed")));
}

#[test]
fn cached_statements_survive_transactions_savepoints_and_rollback() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    query(&mut conn, "CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT)");
    let insert = "INSERT INTO t (b) VALUES (?)";
    for round in 0..3 {
        query(&mut conn, "BEGIN");
        assert_eq!(
            run(&mut conn, insert, vec![text("kept")])
                .unwrap()
                .rows_affected,
            1
        );
        query(&mut conn, "SAVEPOINT sp");
        assert_eq!(
            run(&mut conn, insert, vec![text("undone")])
                .unwrap()
                .rows_affected,
            1
        );
        // A read between writes reports no rows affected, also when reused.
        assert_eq!(query(&mut conn, "SELECT b FROM t").rows_affected, 0);
        query(&mut conn, "ROLLBACK TO SAVEPOINT sp");
        query(&mut conn, "RELEASE SAVEPOINT sp");
        query(&mut conn, "COMMIT");
        assert_eq!(count(&mut conn, "t"), SqlValue::Integer(round + 1));

        query(&mut conn, "BEGIN");
        run(&mut conn, insert, vec![text("rolled back")]).unwrap();
        query(&mut conn, "ROLLBACK");
        assert_eq!(count(&mut conn, "t"), SqlValue::Integer(round + 1));
    }
    for sql in [
        "BEGIN",
        "COMMIT",
        "ROLLBACK",
        "SAVEPOINT sp",
        "ROLLBACK TO SAVEPOINT sp",
        "RELEASE SAVEPOINT sp",
        insert,
    ] {
        assert!(conn.stmt_cache.contains(sql), "{sql}");
    }

    // A statement prepared against a table that a rollback then removes
    // fails cleanly, and works again once the table exists.
    query(&mut conn, "BEGIN");
    query(&mut conn, "CREATE TABLE gone (v TEXT)");
    let probe = "SELECT v FROM gone";
    assert_eq!(query(&mut conn, probe).rows.len(), 0);
    assert!(conn.stmt_cache.contains(probe));
    query(&mut conn, "ROLLBACK");
    assert!(run(&mut conn, probe, Vec::new()).is_err());
    assert!(!conn.stmt_cache.contains(probe));
    query(&mut conn, "CREATE TABLE gone (v TEXT)");
    assert_eq!(query(&mut conn, probe).rows.len(), 0);

    // COMMIT with no transaction fails; the cached COMMIT is discarded and
    // the next transaction still commits.
    assert!(run(&mut conn, "COMMIT", Vec::new()).is_err());
    assert!(!conn.stmt_cache.contains("COMMIT"));
    query(&mut conn, "BEGIN");
    run(&mut conn, insert, vec![text("after")]).unwrap();
    query(&mut conn, "COMMIT");
    assert_eq!(count(&mut conn, "t"), SqlValue::Integer(4));
}

#[test]
fn failed_statement_is_finalized_instead_of_cached() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    query(
        &mut conn,
        "CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT UNIQUE)",
    );
    let insert = "INSERT INTO t (a, b) VALUES (?, ?)";
    run(&mut conn, insert, vec![SqlValue::Integer(1), text("one")]).unwrap();
    assert!(conn.stmt_cache.contains(insert));

    // A step that fails on a cached statement.
    let step_err = run(&mut conn, insert, vec![SqlValue::Integer(2), text("one")]);
    assert!(matches!(step_err, Err(PortError::Io(msg)) if msg.contains("UNIQUE")));
    assert!(!conn.stmt_cache.contains(insert));

    // A bind that fails after an earlier value was bound.
    run(&mut conn, insert, vec![SqlValue::Integer(2), text("two")]).unwrap();
    assert!(conn.stmt_cache.contains(insert));
    let too_many = vec![SqlValue::Integer(3), text("secret"), text("extra")];
    assert!(run(&mut conn, insert, too_many).is_err());
    assert!(!conn.stmt_cache.contains(insert));

    // A batch that fails on its second row, mid-way through the statement.
    let batch = vec![
        vec![SqlValue::Integer(3), text("three")],
        vec![SqlValue::Integer(4), text("three")],
        vec![SqlValue::Integer(5), text("five")],
    ];
    assert!(conn.exec_many(insert, &batch).is_err());
    assert!(!conn.stmt_cache.contains(insert));
    assert_eq!(count(&mut conn, "t"), SqlValue::Integer(3));

    // A query that fails after it returned rows: `abs` overflows on row two.
    query(&mut conn, "CREATE TABLE n (v INTEGER)");
    query(
        &mut conn,
        "INSERT INTO n VALUES (1), (-9223372036854775808)",
    );
    let overflow = "SELECT abs(v) FROM n ORDER BY v DESC";
    assert!(run(&mut conn, overflow, Vec::new()).is_err());
    assert!(!conn.stmt_cache.contains(overflow));

    // The JSON surface: a result it refuses to encode, on a cached statement.
    let blob = "SELECT CASE WHEN ?1 THEN zeroblob(4) ELSE 'text' END AS v";
    let fine = conn
        .exec_json(blob, Some(&json!([0])), RowMode::Array)
        .unwrap();
    assert_eq!(fine, vec![json!(["text"])]);
    assert!(conn.stmt_cache.contains(blob));
    let refused = conn.exec_json(blob, Some(&json!([1])), RowMode::Array);
    assert!(matches!(refused, Err(NativeSqliteError::InvalidInput(_))));
    assert!(!conn.stmt_cache.contains(blob));

    // Every statement still works after its failure.
    let batch_ok = vec![
        vec![SqlValue::Integer(6), text("six")],
        vec![SqlValue::Integer(7), text("seven")],
    ];
    assert_eq!(conn.exec_many(insert, &batch_ok).unwrap(), 2);
    assert!(conn.stmt_cache.contains(insert));
    assert_eq!(
        conn.exec_many(insert, &[vec![SqlValue::Integer(8)]])
            .unwrap(),
        1
    );
    let last = query(&mut conn, "SELECT b FROM t WHERE a = 8");
    assert_eq!(last.rows[0].columns.get("b"), Some(&SqlValue::Null));
}

#[test]
fn close_finalizes_cached_statements_and_releases_the_database() {
    let dir = temp_dir("stmt-cache-close");
    let path = dir.join("store.sqlite3");
    let path_str = path.to_str().unwrap();
    let key = [7_u8; 32];

    let mut conn = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
    query(&mut conn, "CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT)");
    run(
        &mut conn,
        "INSERT INTO t (b) VALUES (?)",
        vec![text("kept")],
    )
    .unwrap();
    assert_eq!(count(&mut conn, "t"), SqlValue::Integer(1));
    assert!(conn.stmt_cache.len() >= 2);

    // Explicit close: nothing stays prepared, and the path can be reopened.
    conn.close_now();
    assert_eq!(conn.stmt_cache.len(), 0);
    assert!(matches!(
        run(&mut conn, "SELECT 1", Vec::new()),
        Err(PortError::Unavailable(_))
    ));
    assert_eq!(conn.stmt_cache.len(), 0);
    conn.close_now();

    // A wrong key fails inside `open_persistent`, after its header read was
    // prepared; that connection is closed on the error path.
    let wrong = NativeSqliteConnection::open_persistent(path_str, &[8_u8; 32]).unwrap_err();
    assert_eq!(wrong.kind(), "notadb");

    // Drop: the same, with statements still cached.
    {
        let mut reopened = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
        assert_eq!(count(&mut reopened, "t"), SqlValue::Integer(1));
        assert!(reopened.stmt_cache.len() >= 1);
    }
    let mut last = NativeSqliteConnection::open_persistent(path_str, &key).unwrap();
    assert_eq!(count(&mut last, "t"), SqlValue::Integer(1));
    drop(last);
    fs::remove_dir_all(&dir).unwrap();
}

/// How often SQLite compiled the cached statement for `sql` again.
#[allow(unsafe_code)]
fn reprepare_count(conn: &mut NativeSqliteConnection, sql: &str) -> i32 {
    let mut lease = conn.stmt_cache.checkout(sql).unwrap();
    // SAFETY: `lease.raw()` is a live statement handle owned by `lease`.
    let count =
        unsafe { ffi::sqlite3_stmt_status(lease.raw(), ffi::SQLITE_STMTSTATUS_REPREPARE, 0) };
    lease.mark_reusable();
    count
}

fn texts(result: &SqlQueryResult, column: &str) -> Vec<SqlValue> {
    result
        .rows
        .iter()
        .map(|row| row.columns.get(column).cloned().unwrap())
        .collect()
}

#[test]
fn reused_statement_is_not_compiled_again_for_new_bindings() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    query(
        &mut conn,
        "CREATE TABLE g (o TEXT NOT NULL, c TEXT NOT NULL, s INTEGER NOT NULL, flag INTEGER, \
         PRIMARY KEY (o, c))",
    );
    query(
        &mut conn,
        "INSERT INTO g VALUES ('a', 'a2', 2, 0), ('a', 'a1', 1, 1), ('b', 'b1', 1, 7)",
    );

    // SQLite marks `?1` here as able to change the query plan. Releasing the
    // binding after each use must not make it compile the statement again.
    let by_owner = "SELECT c FROM g WHERE o = ?1 ORDER BY s ASC";
    for (owner, expected) in [("a", vec!["a1", "a2"]), ("b", vec!["b1"]), ("c", vec![])] {
        let result = run(&mut conn, by_owner, vec![text(owner)]).unwrap();
        let expected: Vec<SqlValue> = expected.into_iter().map(text).collect();
        assert_eq!(texts(&result, "c"), expected, "{owner}");
    }
    assert_eq!(reprepare_count(&mut conn, by_owner), 0);

    // The same holds between the rows of a batch, which releases bindings
    // after every row. A read-only statement is a valid batch.
    let by_owner_desc = "SELECT c FROM g WHERE o = ?1 ORDER BY s DESC";
    let batch = vec![vec![text("a")], vec![text("b")], vec![text("c")]];
    assert_eq!(conn.exec_many(by_owner_desc, &batch).unwrap(), 0);
    assert_eq!(reprepare_count(&mut conn, by_owner_desc), 0);

    // Where the value does matter to the planner (an integer that is or is
    // not 0 or 1), SQLite compiles again by itself and every answer is right.
    let by_flag = "SELECT c FROM g WHERE flag = ?1 ORDER BY s ASC";
    for (flag, expected) in [(0, "a2"), (7, "b1"), (1, "a1"), (7, "b1"), (0, "a2")] {
        let result = run(&mut conn, by_flag, vec![SqlValue::Integer(flag)]).unwrap();
        assert_eq!(texts(&result, "c"), vec![text(expected)], "{flag}");
    }
    assert!(conn.stmt_cache.contains(by_flag));
}
