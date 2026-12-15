//! Stateful Protobuf handlers for `EngineSystemService` and `EngineSliceService`.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::schema::{
    LOCAL_SCHEMA_LATEST_VERSION, all_tables, ensure_full_database_schema,
};
use tearleads_engine::projectors::ALL_REGISTERED_DOCUMENT_KINDS;
use tearleads_proto::engine::v1::{
    ClearSessionRequest, ClearSessionResponse, DatabaseTableCharacteristic,
    EngineSliceServiceHandler, EngineSystemServiceHandler, GetDatabaseCharacteristicsRequest,
    GetDatabaseCharacteristicsResponse, GetVersionRequest, GetVersionResponse,
    InstallBlobKeyRequest, InstallBlobKeyResponse, ListSliceRevisionsRequest,
    ListSliceRevisionsResponse, MigrateSchemaRequest, MigrateSchemaResponse, SliceRevisionEntry,
};
use tearleads_viewmodels::slice::SliceId;

use crate::commands_queries::sql_u64;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError};
use crate::session_state::decode_raw_blob_key;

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

struct DatabaseCharacteristics {
    total_row_count: u64,
    tables: Vec<DatabaseTableCharacteristic>,
}

#[inline(never)]
fn collect_database_characteristics<H: EngineHostCallbacks>(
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

    let mut shadow_names = BTreeSet::new();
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
        tables.push(DatabaseTableCharacteristic { name, row_count });
    }

    Ok(DatabaseCharacteristics {
        total_row_count,
        tables,
    })
}

/// JSON command wrapper around [`collect_database_characteristics`].
#[inline(never)]
pub(crate) fn cmd_get_database_characteristics<H: EngineHostCallbacks>(
    host: &H,
) -> Result<Value, (&'static str, String)> {
    let stats = collect_database_characteristics(host)?;
    let tables: Vec<Value> = stats
        .tables
        .into_iter()
        .map(|t| json!({ "name": t.name, "rowCount": t.row_count }))
        .collect();
    Ok(json!({
        "tableCount": tables.len(),
        "totalRowCount": stats.total_row_count,
        "tables": tables,
    }))
}

fn usize_to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

impl<H: EngineHostCallbacks> EngineSystemServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn get_version(
        &mut self,
        _request: GetVersionRequest,
    ) -> Result<GetVersionResponse, Self::Error> {
        Ok(GetVersionResponse {
            version: tearleads_core::CORE_VERSION.to_owned(),
            schema_version: LOCAL_SCHEMA_LATEST_VERSION,
            table_count: usize_to_u32(all_tables().len()),
            registered_kinds: ALL_REGISTERED_DOCUMENT_KINDS
                .iter()
                .map(|kind| (*kind).to_owned())
                .collect(),
        })
    }

    fn migrate_schema(
        &mut self,
        _request: MigrateSchemaRequest,
    ) -> Result<MigrateSchemaResponse, Self::Error> {
        let mut storage = HostStoragePort::new(self.host);
        let now_ms = i64::try_from(self.host.now_ms()).unwrap_or(i64::MAX);
        ensure_full_database_schema(&mut storage, now_ms)
            .map_err(|err| EngineProtoError::from_cmd_err(("schema_error", err.to_string())))?;
        self.state.backup_sessions.sweep_orphaned_chunks(self.host);
        self.state.bump_slices(&SliceId::ALL);
        Ok(MigrateSchemaResponse {
            schema_version: LOCAL_SCHEMA_LATEST_VERSION,
            table_count: usize_to_u32(all_tables().len()),
        })
    }

    fn install_blob_key(
        &mut self,
        request: InstallBlobKeyRequest,
    ) -> Result<InstallBlobKeyResponse, Self::Error> {
        let (key, namespace) = decode_raw_blob_key(&request.blob_key, &request.blob_namespace)
            .map_err(EngineProtoError::from_cmd_err)?;
        self.state
            .latch_local_seeding_policy(request.allow_local_seeding)
            .map_err(EngineProtoError::from_cmd_err)?;
        self.state.install_blob_encryption(key, namespace);
        Ok(InstallBlobKeyResponse { installed: true })
    }

    fn clear_session(
        &mut self,
        _request: ClearSessionRequest,
    ) -> Result<ClearSessionResponse, Self::Error> {
        self.state.backup_sessions.cleanup_all(self.host);
        self.state.clear();
        self.state.bump_slices(&SliceId::ALL);
        Ok(ClearSessionResponse { cleared: true })
    }

    fn get_database_characteristics(
        &mut self,
        _request: GetDatabaseCharacteristicsRequest,
    ) -> Result<GetDatabaseCharacteristicsResponse, Self::Error> {
        let stats =
            collect_database_characteristics(self.host).map_err(EngineProtoError::from_cmd_err)?;
        Ok(GetDatabaseCharacteristicsResponse {
            table_count: usize_to_u32(stats.tables.len()),
            total_row_count: stats.total_row_count,
            tables: stats.tables,
        })
    }
}

impl<H: EngineHostCallbacks> EngineSliceServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn list_slice_revisions(
        &mut self,
        _request: ListSliceRevisionsRequest,
    ) -> Result<ListSliceRevisionsResponse, Self::Error> {
        let revisions = self
            .state
            .all_slice_revisions()
            .into_iter()
            .map(|(slice, rev)| SliceRevisionEntry {
                slice: slice.key().to_owned(),
                revision: rev.0,
            })
            .collect();
        Ok(ListSliceRevisionsResponse { revisions })
    }
}
