//! Transactional local SQLite schema migration runner over [`StoragePort`].

use thiserror::Error;

use crate::persistence::migrations::{
    LOCAL_SCHEMA_BASELINE_NAME, LOCAL_SCHEMA_BASELINE_VERSION, LocalSchemaState, LocalSchemaStep,
    classify_local_schema, local_schema_state_error, validate_local_schema_migrations,
};
use crate::ports::{PortError, SqlQuery, SqlRow, SqlValue, StoragePort};

use super::migrations_registry::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, LocalMigrationSpec, exec_plain,
};
use super::migrations_steps::apply_canonical_step;

/// Name of the append-only local schema migration ledger table.
pub const LOCAL_SCHEMA_MIGRATIONS_TABLE: &str = "local_schema_migrations";

/// Canonical DDL for [`LOCAL_SCHEMA_MIGRATIONS_TABLE`].
pub const LOCAL_SCHEMA_MIGRATIONS_DDL: &str = r#"CREATE TABLE IF NOT EXISTS "local_schema_migrations" ("version" INTEGER PRIMARY KEY NOT NULL, "name" TEXT NOT NULL, "applied_at" INTEGER NOT NULL)"#;

const MIGRATION_SAVEPOINT: &str = "local_schema_migration";
const RECORD_STEP_SQL: &str =
    r#"INSERT INTO "local_schema_migrations" (version, name, applied_at) VALUES (?1, ?2, ?3)"#;

/// Errors raised while inspecting, migrating, or ensuring the local SQLite schema.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SchemaError {
    /// Underlying [`StoragePort`] failure.
    #[error(transparent)]
    Storage(#[from] PortError),
    /// Database ledger is ahead of this build or diverged from its history.
    #[error("{0}")]
    Refused(String),
    /// A pre-existing table lacks a column required by this build.
    #[error(
        "Local database schema for {table} is obsolete; reset the local database before continuing"
    )]
    ObsoleteTable {
        /// Table whose stored columns are missing a required column.
        table: String,
        /// First required column found missing.
        missing_column: String,
    },
    /// One migration step refused the database (for example a queued v15 rotation baseline).
    #[error("{reason}")]
    MigrationStepFailed {
        /// Version number of the failing step.
        version: u32,
        /// Human-readable refusal message.
        reason: String,
    },
    /// Invalid savepoint identifier or migration registry input.
    #[error("invalid schema operation: {0}")]
    InvalidInput(String),
    /// Attempted to execute a migration version outside the canonical registry.
    #[error("unknown local schema migration version {0}")]
    UnknownMigrationVersion(u32),
}

impl SchemaError {
    /// Returns `true` when this error stems from exhausted local disk space or
    /// browser storage quota.
    #[must_use]
    pub const fn is_storage_full(&self) -> bool {
        matches!(self, Self::Storage(err) if err.is_storage_full())
    }
}

/// Snapshot of a database's ledger and user-table presence read from `sqlite_master`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSchemaCatalogRead {
    /// Parsed ledger steps sorted by version, or `None` if any row was malformed.
    pub ledger: Option<Vec<LocalSchemaStep>>,
    /// Whether any non-`sqlite_%` user table besides `local_schema_migrations` exists.
    pub has_user_tables: bool,
}

/// Returns the full canonical migration list (`baseline` at v1 through
/// [`super::LOCAL_SCHEMA_LATEST_VERSION`]).
#[must_use]
pub fn canonical_local_schema_steps() -> Vec<LocalSchemaStep> {
    let mut steps = Vec::with_capacity(CANONICAL_LOCAL_SCHEMA_MIGRATIONS.len() + 1);
    steps.push(LocalSchemaStep {
        version: LOCAL_SCHEMA_BASELINE_VERSION,
        name: LOCAL_SCHEMA_BASELINE_NAME.to_owned(),
    });
    for spec in CANONICAL_LOCAL_SCHEMA_MIGRATIONS {
        steps.push(LocalSchemaStep {
            version: spec.version,
            name: spec.name.to_owned(),
        });
    }
    steps
}

/// Runs `operation` inside a named SQLite `SAVEPOINT`, rolling back and
/// releasing the savepoint if `operation` returns an error or `RELEASE` fails.
///
/// Works identically standalone (implicit transaction) or nested inside an
/// outer `BEGIN ... COMMIT` transaction (such as a `.tbu` backup restore).
///
/// # Errors
/// Returns [`SchemaError::InvalidInput`] if `savepoint_name` is not lowercase
/// ASCII `snake_case`, or propagates any [`SchemaError`] from `operation` or
/// SQLite savepoint commands.
#[inline(never)]
fn begin_schema_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint_name: &str,
) -> Result<(), SchemaError> {
    if savepoint_name.is_empty()
        || !savepoint_name
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'_'))
    {
        return Err(SchemaError::InvalidInput(format!(
            "invalid SQLite savepoint name: {savepoint_name}"
        )));
    }
    exec_plain(storage, &format!("SAVEPOINT {savepoint_name}"))
}

#[inline(never)]
fn release_schema_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint_name: &str,
) -> Result<(), SchemaError> {
    if let Err(release_err) = exec_plain(storage, &format!("RELEASE SAVEPOINT {savepoint_name}")) {
        let _ = rollback_and_release_savepoint(storage, savepoint_name);
        return Err(release_err);
    }
    Ok(())
}

/// Runs `operation` inside a named SQLite `SAVEPOINT`, rolling back and
/// releasing the savepoint if `operation` returns an error or `RELEASE` fails.
///
/// Works identically standalone (implicit transaction) or nested inside an
/// outer `BEGIN ... COMMIT` transaction (such as a `.tbu` backup restore).
///
/// # Errors
/// Returns [`SchemaError::InvalidInput`] if `savepoint_name` is not lowercase
/// ASCII `snake_case`, or propagates any [`SchemaError`] from `operation` or
/// SQLite savepoint commands.
pub fn with_savepoint<S, T, F>(
    storage: &mut S,
    savepoint_name: &str,
    operation: F,
) -> Result<T, SchemaError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, SchemaError>,
{
    begin_schema_savepoint(storage, savepoint_name)?;
    match operation(storage) {
        Ok(value) => {
            release_schema_savepoint(storage, savepoint_name)?;
            Ok(value)
        }
        Err(err) => {
            let _ = rollback_and_release_savepoint(storage, savepoint_name);
            Err(err)
        }
    }
}

#[inline(never)]
fn rollback_and_release_savepoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    savepoint_name: &str,
) -> Result<(), SchemaError> {
    let rollback = exec_plain(storage, &format!("ROLLBACK TO SAVEPOINT {savepoint_name}"));
    let release = exec_plain(storage, &format!("RELEASE SAVEPOINT {savepoint_name}"));
    rollback.and(release)
}

/// Parses raw rows from `local_schema_migrations` (`version`, `name`), returning
/// `None` if any row has malformed column types or out-of-range versions.
#[must_use]
pub fn parse_local_schema_ledger_rows(rows: &[SqlRow]) -> Option<Vec<LocalSchemaStep>> {
    let mut steps = Vec::with_capacity(rows.len());
    for row in rows {
        let Some(SqlValue::Integer(raw_version)) = row.columns.get("version") else {
            return None;
        };
        let version = u32::try_from(*raw_version).ok()?;
        let Some(SqlValue::Text(name)) = row.columns.get("name") else {
            return None;
        };
        steps.push(LocalSchemaStep {
            version,
            name: name.clone(),
        });
    }
    tearleads_core::canonical::sort_stable_by_key(&mut steps, |step| step.version);
    Some(steps)
}

fn read_non_negative_count(row: &SqlRow, column: &str) -> i64 {
    match row.columns.get(column) {
        Some(SqlValue::Integer(val)) => (*val).max(0),
        _ => 0,
    }
}

/// Reads `sqlite_master` and (when present) `local_schema_migrations` to inspect
/// whether the database is fresh, legacy, behind, current, ahead, or diverged.
///
/// # Errors
/// Returns [`SchemaError::Storage`] on SQLite query failure.
pub fn read_local_schema<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<LocalSchemaCatalogRead, SchemaError> {
    let catalog = storage.exec(&SqlQuery {
        sql: "SELECT \
                coalesce(sum(lower(name) = ?1), 0) AS ledger_tables, \
                coalesce(sum(lower(name) <> ?2), 0) AS user_tables \
              FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            .to_owned(),
        bindings: vec![
            SqlValue::Text(LOCAL_SCHEMA_MIGRATIONS_TABLE.to_owned()),
            SqlValue::Text(LOCAL_SCHEMA_MIGRATIONS_TABLE.to_owned()),
        ],
    })?;
    let (ledger_tables, user_tables) = catalog.rows.first().map_or((0_i64, 0_i64), |row| {
        (
            read_non_negative_count(row, "ledger_tables"),
            read_non_negative_count(row, "user_tables"),
        )
    });
    let ledger = if ledger_tables > 0 {
        let rows = storage.exec(&SqlQuery {
            sql: format!(r#"SELECT version, name FROM "{LOCAL_SCHEMA_MIGRATIONS_TABLE}""#),
            bindings: Vec::new(),
        })?;
        parse_local_schema_ledger_rows(&rows.rows)
    } else {
        Some(Vec::new())
    };
    Ok(LocalSchemaCatalogRead {
        ledger,
        has_user_tables: user_tables > 0,
    })
}

fn classify_against_specs(
    catalog: &LocalSchemaCatalogRead,
    specs: &[LocalMigrationSpec],
) -> LocalSchemaState {
    let declared: Vec<(f64, &str)> = specs
        .iter()
        .map(|spec| (f64::from(spec.version), spec.name))
        .collect();
    let ledger_pairs: Option<Vec<(f64, &str)>> = catalog.ledger.as_ref().map(|steps| {
        steps
            .iter()
            .map(|step| (f64::from(step.version), step.name.as_str()))
            .collect()
    });
    classify_local_schema(ledger_pairs.as_deref(), catalog.has_user_tables, &declared)
}

fn record_steps<S: StoragePort + ?Sized>(
    storage: &mut S,
    steps: &[LocalSchemaStep],
    applied_at_ms: i64,
) -> Result<(), SchemaError> {
    if steps.is_empty() {
        return Ok(());
    }
    let batch: Vec<Vec<SqlValue>> = steps
        .iter()
        .map(|step| {
            vec![
                SqlValue::Integer(i64::from(step.version)),
                SqlValue::Text(step.name.clone()),
                SqlValue::Integer(applied_at_ms),
            ]
        })
        .collect();
    let _ = storage.exec_many(RECORD_STEP_SQL, &batch)?;
    Ok(())
}

/// Validates that ledger rows from a `.tbu` backup can be opened by this build
/// (not ahead and not diverged). Empty rows indicate a pre-ledger backup that
/// restores at baseline.
///
/// # Errors
/// Returns [`SchemaError::Refused`] when the backup ledger is ahead or diverged.
pub fn assert_restorable_local_schema_ledger(rows: &[SqlRow]) -> Result<(), SchemaError> {
    let catalog = LocalSchemaCatalogRead {
        ledger: parse_local_schema_ledger_rows(rows),
        has_user_tables: true,
    };
    let state = classify_against_specs(&catalog, CANONICAL_LOCAL_SCHEMA_MIGRATIONS);
    if let Some(reason) = local_schema_state_error(&state) {
        return Err(SchemaError::Refused(reason));
    }
    Ok(())
}

/// Migrates `storage` to [`super::LOCAL_SCHEMA_LATEST_VERSION`] using
/// the canonical append-only migrations list.
///
/// # Errors
/// Returns [`SchemaError::Refused`] if the database is ahead or diverged,
/// [`SchemaError::MigrationStepFailed`] if a step refuses obsolete data, or
/// [`SchemaError::Storage`] on SQLite I/O failure. Any failure rolls back the
/// entire migration savepoint cleanly.
pub fn migrate_local_schema<S: StoragePort + ?Sized>(
    storage: &mut S,
    now_ms: i64,
) -> Result<LocalSchemaState, SchemaError> {
    migrate_local_schema_with_verify(storage, now_ms, |_| Ok(()))
}

/// Migrates `storage` to the latest canonical schema version, running `verify`
/// inside the same savepoint before commit so any verification failure rolls
/// back every applied migration step and ledger row.
///
/// # Errors
/// Returns any [`SchemaError`] raised by classification, migration execution,
/// `verify`, or SQLite.
pub fn migrate_local_schema_with_verify<S, V>(
    storage: &mut S,
    now_ms: i64,
    verify: V,
) -> Result<LocalSchemaState, SchemaError>
where
    S: StoragePort + ?Sized,
    V: FnOnce(&mut S) -> Result<(), SchemaError>,
{
    migrate_local_schema_subset(storage, CANONICAL_LOCAL_SCHEMA_MIGRATIONS, now_ms, verify)
}

/// Migrates `storage` through a prefix `specs` of
/// [`CANONICAL_LOCAL_SCHEMA_MIGRATIONS`], primarily useful for testing upgrades
/// from older versions.
///
/// # Errors
/// Returns [`SchemaError::InvalidInput`] if `specs` has invalid version ordering,
/// or any migration/verification/storage error.
pub fn migrate_local_schema_subset<S, V>(
    storage: &mut S,
    specs: &[LocalMigrationSpec],
    now_ms: i64,
    verify: V,
) -> Result<LocalSchemaState, SchemaError>
where
    S: StoragePort + ?Sized,
    V: FnOnce(&mut S) -> Result<(), SchemaError>,
{
    let mut verify_once = Some(verify);
    migrate_local_schema_subset_dyn(storage, specs, now_ms, &mut |tx| {
        verify_once.take().map_or(Ok(()), |f| f(tx))
    })
}

#[inline(never)]
fn migrate_local_schema_subset_dyn<S: StoragePort + ?Sized>(
    storage: &mut S,
    specs: &[LocalMigrationSpec],
    now_ms: i64,
    verify: &mut dyn FnMut(&mut S) -> Result<(), SchemaError>,
) -> Result<LocalSchemaState, SchemaError> {
    let declared: Vec<(f64, &str)> = specs
        .iter()
        .map(|spec| (f64::from(spec.version), spec.name))
        .collect();
    validate_local_schema_migrations(&declared)
        .map_err(|err| SchemaError::InvalidInput(err.to_string()))?;
    if !CANONICAL_LOCAL_SCHEMA_MIGRATIONS.starts_with(specs) {
        return Err(SchemaError::InvalidInput(
            "migration subset must be a prefix of CANONICAL_LOCAL_SCHEMA_MIGRATIONS".to_owned(),
        ));
    }

    let catalog = read_local_schema(storage)?;
    let state = classify_against_specs(&catalog, specs);
    if let Some(reason) = local_schema_state_error(&state) {
        return Err(SchemaError::Refused(reason));
    }

    match &state {
        LocalSchemaState::Current { .. } => {
            verify(storage)?;
            Ok(state)
        }
        LocalSchemaState::Fresh { record } => {
            with_savepoint(storage, MIGRATION_SAVEPOINT, |tx| {
                exec_plain(tx, LOCAL_SCHEMA_MIGRATIONS_DDL)?;
                record_steps(tx, record, now_ms)?;
                verify(tx)
            })?;
            Ok(state)
        }
        LocalSchemaState::Legacy {
            record,
            pending_versions,
        } => {
            with_savepoint(storage, MIGRATION_SAVEPOINT, |tx| {
                exec_plain(tx, LOCAL_SCHEMA_MIGRATIONS_DDL)?;
                record_steps(tx, record, now_ms)?;
                run_pending_versions(tx, specs, pending_versions, now_ms)?;
                verify(tx)
            })?;
            Ok(state)
        }
        LocalSchemaState::Behind {
            pending_versions, ..
        } => {
            with_savepoint(storage, MIGRATION_SAVEPOINT, |tx| {
                exec_plain(tx, LOCAL_SCHEMA_MIGRATIONS_DDL)?;
                run_pending_versions(tx, specs, pending_versions, now_ms)?;
                verify(tx)
            })?;
            Ok(state)
        }
        LocalSchemaState::Ahead { .. } | LocalSchemaState::Diverged { .. } => {
            let reason = local_schema_state_error(&state)
                .unwrap_or_else(|| "Local database schema cannot be opened".to_owned());
            Err(SchemaError::Refused(reason))
        }
    }
}

fn run_pending_versions<S: StoragePort + ?Sized>(
    storage: &mut S,
    specs: &[LocalMigrationSpec],
    pending_versions: &[u32],
    now_ms: i64,
) -> Result<(), SchemaError> {
    for &version in pending_versions {
        let Some(spec) = specs.iter().find(|candidate| candidate.version == version) else {
            return Err(SchemaError::UnknownMigrationVersion(version));
        };
        apply_canonical_step(storage, spec.version)?;
        let step = LocalSchemaStep {
            version: spec.version,
            name: spec.name.to_owned(),
        };
        record_steps(storage, &[step], now_ms)?;
    }
    Ok(())
}

#[cfg(test)]
mod count_tests {

    use super::*;

    #[test]
    fn read_non_negative_count_clamps_negative_and_handles_missing_values() {
        let mut columns = tearleads_core::canonical::StringMap::new();
        let _ = columns.insert("neg".to_owned(), SqlValue::Integer(-5));
        let _ = columns.insert("pos".to_owned(), SqlValue::Integer(7));
        let _ = columns.insert("text".to_owned(), SqlValue::Text("3".to_owned()));
        let row = SqlRow {
            columns: columns.into(),
        };
        assert_eq!(read_non_negative_count(&row, "neg"), 0);
        assert_eq!(read_non_negative_count(&row, "pos"), 7);
        assert_eq!(read_non_negative_count(&row, "text"), 0);
        assert_eq!(read_non_negative_count(&row, "missing"), 0);
    }
}
