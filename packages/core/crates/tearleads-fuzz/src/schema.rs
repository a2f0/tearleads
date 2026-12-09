#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlRow, SqlValue, StoragePort};
use tearleads_client::schema::{
    LOCAL_SCHEMA_LATEST_VERSION, SchemaError, all_tables, assert_restorable_local_schema_ledger,
    canonical_local_schema_steps, find_table, parse_local_schema_ledger_rows, with_savepoint,
};

struct NoopStorage;

impl StoragePort for NoopStorage {
    fn exec(&mut self, _query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        Ok(SqlQueryResult::default())
    }
}

#[test]
fn fuzz_parse_and_restorable_local_schema_ledger_never_panics_and_enforces_history() {
    let canonical = canonical_local_schema_steps();
    bolero::check!()
        .with_type::<Vec<(i64, String, u8)>>()
        .for_each(|raw| {
            let rows: Vec<SqlRow> = raw
                .iter()
                .take(40)
                .map(|(ver, name, kind)| {
                    let mut columns = BTreeMap::new();
                    let v = match kind % 4 {
                        0 => SqlValue::Integer(*ver),
                        1 => SqlValue::Text(ver.to_string()),
                        2 => SqlValue::Null,
                        _ => SqlValue::Real(1.5),
                    };
                    let n = if kind % 5 == 0 {
                        SqlValue::Null
                    } else {
                        SqlValue::Text(name.clone())
                    };
                    columns.insert("version".to_owned(), v);
                    columns.insert("name".to_owned(), n);
                    SqlRow { columns }
                })
                .collect();

            let parsed = parse_local_schema_ledger_rows(&rows);
            let res = assert_restorable_local_schema_ledger(&rows);

            if parsed.is_none() {
                assert!(matches!(res, Err(SchemaError::Refused(_))));
            } else if let Some(steps) = parsed {
                let is_valid_prefix = steps.len() <= canonical.len()
                    && steps
                        .iter()
                        .enumerate()
                        .all(|(idx, step)| canonical.get(idx) == Some(step));
                if is_valid_prefix {
                    assert!(res.is_ok());
                } else {
                    assert!(matches!(res, Err(SchemaError::Refused(_))));
                }
            }
        });
}

#[test]
fn fuzz_with_savepoint_name_validation_accepts_only_snake_case_ascii() {
    bolero::check!().with_type::<String>().for_each(|name| {
        let mut storage = NoopStorage;
        let expected_ok = !name.is_empty()
            && name
                .bytes()
                .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'));
        let res = with_savepoint(&mut storage, name, |_| Ok(()));
        assert_eq!(res.is_ok(), expected_ok);
    });
}

#[test]
fn fuzz_schema_catalog_lookup_matches_canonical_set() {
    let tables = all_tables();
    assert_eq!(
        canonical_local_schema_steps().len(),
        usize::try_from(LOCAL_SCHEMA_LATEST_VERSION).unwrap()
    );
    bolero::check!()
        .with_type::<String>()
        .for_each(|candidate| {
            let found = find_table(candidate);
            let in_list = tables.iter().find(|t| t.name == candidate).copied();
            assert_eq!(found, in_list);
        });
}
