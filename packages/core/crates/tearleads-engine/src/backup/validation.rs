//! Backup DDL validation and `local_schema_migrations` restorability checking.

use tearleads_client::backup::BackupError;
use tearleads_client::backup::schema::{BackupCreateKind, validate_create_statement};
use tearleads_client::backup::table::{BackupIndex, BackupSqlValue, BackupTable};
use tearleads_client::persistence::migrations::{
    LocalSchemaStep, classify_local_schema, local_schema_state_error,
};
use tearleads_client::schema::{LOCAL_SCHEMA_MIGRATIONS_TABLE, canonical_local_schema_steps};
use tearleads_core::canonical::StringSet;

use super::device_tables::is_device_local_table_name;

/// Validates all backup `CREATE TABLE` / `CREATE [UNIQUE] INDEX` DDL statements,
/// checks case-insensitive name uniqueness, and verifies the
/// `local_schema_migrations` ledger is present whenever user tables exist and is
/// compatible with this build.
///
/// It does not look at device-local tables. A restore ignores them, so an old or
/// damaged one refuses nothing.
///
/// # Errors
/// Returns [`BackupError::Invalid`] if any DDL statement, duplicate name, or
/// migration ledger is invalid, missing for user tables, or ahead/diverged.
pub fn validate_backup_schema(
    tables: &[BackupTable],
    indexes: &[BackupIndex],
) -> Result<(), BackupError> {
    let mut seen_tables = StringSet::new();
    for table in tables
        .iter()
        .filter(|it| !is_device_local_table_name(&it.name))
    {
        if !seen_tables.insert(table.name.to_ascii_lowercase()) {
            return Err(BackupError::Invalid(format!(
                "Backup schema lists table {} more than once.",
                table.name
            )));
        }
        let _ = validate_create_statement(BackupCreateKind::Table, &table.name, &table.sql, None)?;
    }
    let mut seen_indexes = StringSet::new();
    for index in indexes
        .iter()
        .filter(|it| !is_device_local_table_name(&it.table_name))
    {
        if !seen_indexes.insert(index.name.to_ascii_lowercase()) {
            return Err(BackupError::Invalid(format!(
                "Backup schema lists index {} more than once.",
                index.name
            )));
        }
        let _ = validate_create_statement(
            BackupCreateKind::Index,
            &index.name,
            &index.sql,
            Some(&index.table_name),
        )?;
    }
    validate_backup_migration_ledger(tables)
}

fn validate_backup_migration_ledger(tables: &[BackupTable]) -> Result<(), BackupError> {
    let has_user_tables = tables.iter().any(|t| {
        !is_device_local_table_name(&t.name)
            && !t.name.eq_ignore_ascii_case(LOCAL_SCHEMA_MIGRATIONS_TABLE)
    });
    let mut steps = Vec::new();
    if let Some(ledger_table) = tables
        .iter()
        .find(|t| t.name.eq_ignore_ascii_case(LOCAL_SCHEMA_MIGRATIONS_TABLE))
    {
        steps.reserve(ledger_table.rows.len());
        for row in &ledger_table.rows {
            let version = match row.get("version") {
                Some(BackupSqlValue::Number(n))
                    if n.is_finite()
                        && n.fract() == 0.0
                        && *n >= 1.0
                        && *n <= f64::from(u32::MAX) =>
                {
                    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                    {
                        *n as u32
                    }
                }
                _ => {
                    return Err(BackupError::Invalid(
                        "Backup schema ledger contains an invalid version.".to_owned(),
                    ));
                }
            };
            let name = match row.get("name") {
                Some(BackupSqlValue::String(s)) if !s.is_empty() => s.clone(),
                _ => {
                    return Err(BackupError::Invalid(
                        "Backup schema ledger contains an invalid step name.".to_owned(),
                    ));
                }
            };
            steps.push(LocalSchemaStep { version, name });
        }
        tearleads_core::canonical::sort_stable_by_key(&mut steps, |s| s.version);
    }
    let canonical = canonical_local_schema_steps();
    // `classify_local_schema` expects the post-baseline migrations (`v2..=latest`)
    // as `declared` because it prepends the v1 `baseline` entry internally.
    let declared_pairs: Vec<(f64, &str)> = canonical
        .iter()
        .filter(|s| s.version > 1)
        .map(|s| (f64::from(s.version), s.name.as_str()))
        .collect();
    let step_pairs: Vec<(f64, &str)> = steps
        .iter()
        .map(|s| (f64::from(s.version), s.name.as_str()))
        .collect();
    let state = classify_local_schema(Some(&step_pairs), has_user_tables, &declared_pairs);
    if let Some(msg) = local_schema_state_error(&state) {
        return Err(BackupError::Invalid(msg));
    }
    Ok(())
}
