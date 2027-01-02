//! Unit and integration tests for `crate::backup`.

use tearleads_client::backup::table::{BackupRow, BackupSqlValue, BackupTable};
use tearleads_client::schema::{LOCAL_SCHEMA_MIGRATIONS_DDL, LOCAL_SCHEMA_MIGRATIONS_TABLE};

pub(crate) mod backup_e2e_tests;
pub(crate) mod backup_file_fixture;
pub(crate) mod backup_refusal_tests;
pub(crate) mod backup_repair_tests;
pub(crate) mod backup_stream_large_tests;
pub(crate) mod backup_stream_tests;
pub(crate) mod backup_tests;

pub(super) fn baseline_ledger_table() -> BackupTable {
    BackupTable {
        name: LOCAL_SCHEMA_MIGRATIONS_TABLE.to_owned(),
        sql: LOCAL_SCHEMA_MIGRATIONS_DDL.to_owned(),
        columns: vec![
            "version".to_owned(),
            "name".to_owned(),
            "applied_at".to_owned(),
        ],
        rows: vec![BackupRow {
            fields: vec![
                ("version".to_owned(), BackupSqlValue::Number(1.0)),
                (
                    "name".to_owned(),
                    BackupSqlValue::String("baseline".to_owned()),
                ),
                ("applied_at".to_owned(), BackupSqlValue::Number(1.0)),
            ],
        }],
    }
}
