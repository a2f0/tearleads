//! Shared SQLite table-inventory diagnostics collector used by both the JSON
//! (`getDatabaseCharacteristics`) and Protobuf (`GetDatabaseCharacteristics`)
//! handlers.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_core::canonical::StringSet;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::queries::commands_queries::sql_u64;

const FTS5_SHADOW_SUFFIXES: [&str; 5] = ["_data", "_idx", "_content", "_docsize", "_config"];

fn is_virtual_table_sql(sql: &str) -> bool {
    let mut parts = sql.split_whitespace();
    parts
        .next()
        .is_some_and(|w| w.eq_ignore_ascii_case("CREATE"))
        && parts
            .next()
            .is_some_and(|w| w.eq_ignore_ascii_case("VIRTUAL"))
        && parts
            .next()
            .is_some_and(|w| w.eq_ignore_ascii_case("TABLE"))
}

/// Per-table row count entry returned by [`collect_database_characteristics`].
pub(crate) struct DatabaseTableStat {
    pub(crate) name: String,
    pub(crate) row_count: u64,
}

/// Typed SQLite diagnostics returned by [`collect_database_characteristics`].
pub(crate) struct DatabaseCharacteristics {
    pub(crate) total_row_count: u64,
    pub(crate) tables: Vec<DatabaseTableStat>,
}

/// Inspects `sqlite_master` (`type = 'table'`, excluding `sqlite_%`, virtual
/// tables, and FTS5 shadow tables) and counts rows per regular table.
#[inline(never)]
pub(crate) fn collect_database_characteristics<H: EngineHostCallbacks>(
    host: &H,
) -> Result<DatabaseCharacteristics, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let catalog = storage
        .exec(&SqlQuery {
            sql: "SELECT name, sql FROM sqlite_master \
                  WHERE type = 'table' AND name NOT LIKE 'sqlite_%' \
                  ORDER BY name ASC"
                .to_owned(),
            bindings: Vec::new(),
        })
        .map_err(crate::cmd_errors::repo_err)?;

    let mut shadow_names = StringSet::new();
    let mut regular_names = Vec::with_capacity(catalog.rows.len());
    for row in &catalog.rows {
        let Some(SqlValue::Text(name)) = row.columns.get("name") else {
            continue;
        };
        if let Some(SqlValue::Text(sql)) = row.columns.get("sql")
            && is_virtual_table_sql(sql)
        {
            for suffix in FTS5_SHADOW_SUFFIXES {
                shadow_names.insert(format!("{name}{suffix}"));
            }
            continue;
        }
        regular_names.push(name.clone());
    }

    let mut tables = Vec::new();
    let mut total_row_count: u64 = 0;
    for name in regular_names {
        if shadow_names.contains(&name) {
            continue;
        }
        let escaped = name.replace('"', "\"\"");
        let count_res = storage
            .exec(&SqlQuery {
                sql: format!(r#"SELECT COUNT(*) AS cnt FROM "{escaped}""#),
                bindings: Vec::new(),
            })
            .map_err(crate::cmd_errors::repo_err)?;
        let row_count = count_res.rows.first().map_or(0, |r| sql_u64(r, "cnt"));
        total_row_count = total_row_count.saturating_add(row_count);
        tables.push(DatabaseTableStat { name, row_count });
    }

    Ok(DatabaseCharacteristics {
        total_row_count,
        tables,
    })
}
