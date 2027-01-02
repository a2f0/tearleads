//! Test databases and plain queries that the test files share.
#![allow(clippy::unwrap_used)]

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlQueryResult, SqlValue, StoragePort};
use tearleads_client::schema::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, LOCAL_SCHEMA_LATEST_VERSION, ensure_full_database_schema,
    migrate_local_schema, migrate_local_schema_subset,
};

use crate::{NativeSqliteConnection, NativeSqliteError};

/// An in-memory database with the whole current schema.
#[track_caller]
pub(crate) fn open_db() -> NativeSqliteConnection {
    open_db_at(1_765_000_000_000)
}

/// [`open_db`], with its schema created at `now_ms`.
#[track_caller]
pub(crate) fn open_db_at(now_ms: i64) -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, now_ms).unwrap();
    conn
}

/// Runs the migration steps through `version` on a new database, and none after it.
#[track_caller]
pub(crate) fn migrate_through(conn: &mut NativeSqliteConnection, version: u32) {
    let steps = CANONICAL_LOCAL_SCHEMA_MIGRATIONS
        .iter()
        .take_while(|step| step.version <= version)
        .count();
    let steps = CANONICAL_LOCAL_SCHEMA_MIGRATIONS.get(..steps).unwrap();
    assert_eq!(steps.last().unwrap().version, version);
    migrate_local_schema_subset(conn, steps, 1_000, |_| Ok(())).unwrap();
}

/// Runs the migrations, and checks that they started right after `version`.
#[track_caller]
pub(crate) fn assert_upgrades_from(conn: &mut NativeSqliteConnection, version: u32, now_ms: i64) {
    assert_eq!(
        migrate_local_schema(conn, now_ms).unwrap(),
        LocalSchemaState::Behind {
            version,
            pending_versions: (version + 1..=LOCAL_SCHEMA_LATEST_VERSION).collect(),
        }
    );
}

/// Checks that no migration is left to run.
#[track_caller]
pub(crate) fn assert_schema_current(conn: &mut NativeSqliteConnection, now_ms: i64) {
    assert_eq!(
        migrate_local_schema(conn, now_ms).unwrap(),
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION,
        }
    );
}

/// Runs `sql`, which binds nothing and has to succeed.
#[track_caller]
pub(crate) fn query(conn: &mut NativeSqliteConnection, sql: &str) -> SqlQueryResult {
    query_with(conn, sql, Vec::new())
}

/// Runs `sql` with `bindings`. It has to succeed.
#[track_caller]
pub(crate) fn query_with(
    conn: &mut NativeSqliteConnection,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> SqlQueryResult {
    conn.exec(&SqlQuery {
        sql: sql.to_owned(),
        bindings,
    })
    .unwrap()
}

/// The names of the columns of `table`, in order.
#[track_caller]
pub(crate) fn table_columns(conn: &mut NativeSqliteConnection, table: &str) -> Vec<String> {
    let bindings = vec![SqlValue::Text(table.to_owned())];
    query_with(conn, "SELECT name FROM pragma_table_info(?1)", bindings)
        .rows
        .into_iter()
        .filter_map(|row| match row.columns.get("name") {
            Some(SqlValue::Text(s)) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

/// A database file in a new directory of its own, which goes away with the value.
pub(crate) struct TempDb {
    pub(crate) dir: PathBuf,
    pub(crate) path: PathBuf,
}

impl TempDb {
    #[track_caller]
    pub(crate) fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let dir = std::env::temp_dir().join(format!(
            "tearleads-sqlite-test-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.db");
        Self { dir, path }
    }

    /// Opens the file with `key`, which has to succeed.
    #[track_caller]
    pub(crate) fn open(&self, key: &[u8; 32]) -> NativeSqliteConnection {
        NativeSqliteConnection::open_persistent(self.path.to_str().unwrap(), key).unwrap()
    }

    /// Opens the file with `key`, which has to fail.
    #[track_caller]
    pub(crate) fn open_refused(&self, key: &[u8; 32]) -> NativeSqliteError {
        NativeSqliteConnection::open_persistent(self.path.to_str().unwrap(), key).unwrap_err()
    }
}

impl Drop for TempDb {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}
