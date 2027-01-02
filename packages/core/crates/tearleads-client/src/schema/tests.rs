#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use crate::backup::schema::{BackupCreateKind, validate_create_statement};
use crate::persistence::migrations::validate_local_schema_migrations;
use crate::ports::{PortError, SqlQuery, SqlQueryResult, SqlRow, SqlValue, StoragePort};

use super::*;

#[test]
fn canonical_migrations_validate_and_match_latest_version() {
    let pairs: Vec<(f64, &str)> = CANONICAL_LOCAL_SCHEMA_MIGRATIONS
        .iter()
        .map(|spec| (f64::from(spec.version), spec.name))
        .collect();
    validate_local_schema_migrations(&pairs).unwrap();
    assert_eq!(
        CANONICAL_LOCAL_SCHEMA_MIGRATIONS.last().unwrap().version,
        LOCAL_SCHEMA_LATEST_VERSION
    );
    let steps = canonical_local_schema_steps();
    assert_eq!(steps.len(), CANONICAL_LOCAL_SCHEMA_MIGRATIONS.len() + 1);
    assert_eq!(steps[0].version, 1);
    assert_eq!(steps[0].name, "baseline");
    assert_eq!(steps.last().unwrap().version, LOCAL_SCHEMA_LATEST_VERSION);
}

#[test]
fn catalog_matches_generated_database_sqlite_json_without_drift() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let sqlite_json_path = manifest_dir.join("../../../../generated/database/sqlite.json");
    let raw =
        fs::read_to_string(&sqlite_json_path).expect("generated/database/sqlite.json readable");
    let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid sqlite.json");

    let expected_migrations: Vec<String> = parsed["migrations"]
        .as_array()
        .expect("migrations array")
        .iter()
        .map(|v| v.as_str().expect("migration name string").to_owned())
        .collect();
    let actual_migrations: Vec<String> = canonical_local_schema_steps()
        .into_iter()
        .map(|step| step.name)
        .collect();
    assert_eq!(
        actual_migrations, expected_migrations,
        "Rust canonical migrations drifted from generated/database/sqlite.json"
    );

    let json_tables = parsed["tables"].as_array().expect("tables array");
    let rust_tables = all_tables();
    assert_eq!(
        rust_tables.len(),
        json_tables.len(),
        "Rust canonical table count drifted from generated/database/sqlite.json"
    );

    for (rust_table, json_table) in rust_tables.iter().zip(json_tables.iter()) {
        let json_name = json_table["name"].as_str().expect("table name");
        let json_kind = json_table["kind"].as_str().expect("table kind");
        let json_ddl: Vec<&str> = json_table["ddl"]
            .as_array()
            .expect("table ddl array")
            .iter()
            .map(|v| v.as_str().expect("ddl string"))
            .collect();

        assert_eq!(rust_table.name, json_name, "table name mismatch");
        assert_eq!(
            rust_table.kind.as_str(),
            json_kind,
            "table kind mismatch for {json_name}"
        );

        let mut rust_ddl = Vec::with_capacity(1 + rust_table.indexes.len());
        rust_ddl.push(rust_table.create_sql);
        rust_ddl.extend_from_slice(rust_table.indexes);
        assert_eq!(
            rust_ddl, json_ddl,
            "DDL mismatch between Rust catalog and generated/database/sqlite.json for {json_name}"
        );
    }
}

#[test]
fn every_table_ddl_is_unique_valid_and_covers_its_required_columns() {
    let tables = all_tables();
    assert_eq!(tables.len(), 91);
    assert_eq!(client_sdk_tables().len(), 83);
    assert_eq!(fts5_tables().len(), 6);
    assert_eq!(host_projection_tables().len(), 1);

    let mut seen_names = BTreeSet::new();
    let mut sdk_index_count = 0_usize;
    let mut total_index_count = 0_usize;

    for table in tables {
        assert!(
            seen_names.insert(table.name),
            "duplicate table definition: {}",
            table.name
        );
        assert_eq!(find_table(table.name), Some(table));

        if table.kind == TableKind::Table {
            let declared_columns = validate_create_statement(
                BackupCreateKind::Table,
                table.name,
                table.create_sql,
                None,
            )
            .unwrap_or_else(|err| panic!("invalid CREATE TABLE DDL for {}: {err}", table.name));
            let col_set: BTreeSet<String> = declared_columns
                .iter()
                .map(|c| c.to_ascii_lowercase())
                .collect();
            for &required in table.required_columns {
                assert!(
                    col_set.contains(&required.to_ascii_lowercase()),
                    "table {} declares required_column {required} not found in its CREATE TABLE DDL",
                    table.name
                );
            }
            for &index_sql in table.indexes {
                total_index_count += 1;
                if table.category == TableCategory::ClientSdk {
                    sdk_index_count += 1;
                }
                let index_name = extract_index_name(index_sql).unwrap_or_else(|| {
                    panic!("could not extract index name from DDL: {index_sql}")
                });
                let _ = validate_create_statement(
                    BackupCreateKind::Index,
                    index_name,
                    index_sql,
                    Some(table.name),
                )
                .unwrap_or_else(|err| {
                    panic!(
                        "invalid CREATE INDEX DDL {index_name} on {}: {err}",
                        table.name
                    )
                });
            }
        } else {
            assert!(
                table
                    .create_sql
                    .starts_with("CREATE VIRTUAL TABLE IF NOT EXISTS "),
                "virtual table {} must use CREATE VIRTUAL TABLE IF NOT EXISTS",
                table.name
            );
            assert_eq!(table.indexes, [] as [&str; 0]);
        }
    }

    assert_eq!(sdk_index_count, 47);
    assert_eq!(total_index_count, 48);
    assert!(find_table("nonexistent_table").is_none());
}

fn extract_index_name(sql: &str) -> Option<&str> {
    let after_exists = sql.split("IF NOT EXISTS ").nth(1)?;
    let trimmed = after_exists.trim_start();
    if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split('"').next()
    } else {
        trimmed.split_whitespace().next()
    }
}

struct RecordingStorage {
    executed: Vec<String>,
    fail_on_contains: Option<&'static str>,
}

impl StoragePort for RecordingStorage {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.executed.push(query.sql.clone());
        if let Some(needle) = self.fail_on_contains
            && query.sql.contains(needle)
        {
            return Err(PortError::Io(format!("forced failure on {needle}")));
        }
        Ok(SqlQueryResult::default())
    }
}

#[test]
fn with_savepoint_validates_name_commits_and_rolls_back_on_error() {
    let mut storage = RecordingStorage {
        executed: Vec::new(),
        fail_on_contains: None,
    };

    let bad = with_savepoint(&mut storage, "Bad-Name!", |_| Ok(()));
    assert!(matches!(bad, Err(SchemaError::InvalidInput(_))));
    assert_eq!(storage.executed, Vec::<String>::new());

    let ok = with_savepoint(&mut storage, "my_sp_1", |tx| {
        let _ = tx.exec(&SqlQuery {
            sql: "SELECT 1".to_owned(),
            bindings: Vec::new(),
        })?;
        Ok(42_u32)
    });
    assert_eq!(ok.unwrap(), 42);
    assert_eq!(
        storage.executed,
        vec!["SAVEPOINT my_sp_1", "SELECT 1", "RELEASE SAVEPOINT my_sp_1"]
    );

    storage.executed.clear();
    let err: Result<(), SchemaError> = with_savepoint(&mut storage, "rollback_sp", |_| {
        Err(SchemaError::InvalidInput("boom".to_owned()))
    });
    assert!(matches!(err, Err(SchemaError::InvalidInput(_))));
    assert_eq!(
        storage.executed,
        vec![
            "SAVEPOINT rollback_sp",
            "ROLLBACK TO SAVEPOINT rollback_sp",
            "RELEASE SAVEPOINT rollback_sp"
        ]
    );

    let mut release_fail = RecordingStorage {
        executed: Vec::new(),
        fail_on_contains: Some("RELEASE SAVEPOINT fail_rel"),
    };
    let rel_err = with_savepoint(&mut release_fail, "fail_rel", |_| Ok(()));
    assert!(matches!(rel_err, Err(SchemaError::Storage(_))));
    assert!(
        release_fail
            .executed
            .iter()
            .any(|sql| sql == "ROLLBACK TO SAVEPOINT fail_rel")
    );
}

#[test]
fn restorable_ledger_accepts_prefix_and_rejects_empty_ahead_or_diverged() {
    assert!(matches!(
        assert_restorable_local_schema_ledger(&[]),
        Err(SchemaError::Refused(msg)) if msg.contains("local_schema_migrations")
    ));

    let row = |version: i64, name: &str| {
        let mut columns = tearleads_core::canonical::StringMap::new();
        columns.insert("version".to_owned(), SqlValue::Integer(version));
        columns.insert("name".to_owned(), SqlValue::Text(name.to_owned()));
        SqlRow {
            columns: columns.into(),
        }
    };

    assert!(assert_restorable_local_schema_ledger(&[row(1, "baseline")]).is_ok());

    let prefix = assert_restorable_local_schema_ledger(&[
        row(1, "baseline"),
        row(2, "drop_directory_user_public_keys"),
    ]);
    assert!(prefix.is_ok());

    let mut too_new: Vec<SqlRow> = canonical_local_schema_steps()
        .into_iter()
        .map(|s| row(i64::from(s.version), &s.name))
        .collect();
    too_new.push(row(
        i64::from(LOCAL_SCHEMA_LATEST_VERSION) + 1,
        "future_step",
    ));
    assert!(matches!(
        assert_restorable_local_schema_ledger(&too_new),
        Err(SchemaError::Refused(msg)) if msg.contains("newer than this app supports")
    ));

    let diverged = assert_restorable_local_schema_ledger(&[row(1, "wrong_baseline")]);
    assert!(matches!(
        diverged,
        Err(SchemaError::Refused(msg)) if msg.contains("does not match this app")
    ));

    let mut malformed = tearleads_core::canonical::StringMap::new();
    malformed.insert("version".to_owned(), SqlValue::Text("one".to_owned()));
    malformed.insert("name".to_owned(), SqlValue::Text("baseline".to_owned()));
    assert!(
        parse_local_schema_ledger_rows(&[SqlRow {
            columns: malformed.into(),
        }])
        .is_none()
    );
}
