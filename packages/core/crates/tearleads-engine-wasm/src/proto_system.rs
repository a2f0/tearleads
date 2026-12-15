//! Stateful Protobuf handlers for `EngineSystemService` and `EngineSliceService`.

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

use crate::db_characteristics::collect_database_characteristics;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{EngineDispatchCtx, EngineProtoError};
use crate::session_state::decode_raw_blob_key;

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
        let tables: Vec<DatabaseTableCharacteristic> = stats
            .tables
            .into_iter()
            .map(|table| DatabaseTableCharacteristic {
                name: table.name,
                row_count: table.row_count,
            })
            .collect();
        Ok(GetDatabaseCharacteristicsResponse {
            table_count: usize_to_u32(tables.len()),
            total_row_count: stats.total_row_count,
            tables,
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
