//! Stateful Protobuf handler for `EngineBackupService` (`.tbu` v19 export,
//! inspect, restore, and chunked streaming export/restore without base64).

use tearleads_engine::backup::RestoreLocalBackupResult;
use tearleads_proto::engine::v1::{
    AbortBackupSessionRequest, AbortBackupSessionResponse, AppendBackupRestoreChunkRequest,
    AppendBackupRestoreChunkResponse, BeginBackupExportRequest, BeginBackupExportResponse,
    BeginBackupRestoreRequest, BeginBackupRestoreResponse, BlobEncryptionOverride,
    EngineBackupServiceHandler, ExportBackupRequest, ExportBackupResponse,
    FinishBackupExportRequest, FinishBackupExportResponse, FinishBackupRestoreRequest,
    FinishBackupRestoreResponse, InspectBackupRequest, InspectBackupResponse,
    ReadBackupExportChunkRequest, ReadBackupExportChunkResponse, RestoreBackupRequest,
    RestoreBackupResponse,
};
use tearleads_viewmodels::slice::SliceId;
use zeroize::Zeroizing;

use crate::backup_stream_ops::{
    AppendBackupRestoreChunkOutcome, BeginBackupExportOutcome, FinishBackupExportOutcome,
    ReadBackupExportChunkOutcome, abort_backup_session_core, append_backup_restore_chunk_core,
    begin_backup_export_core, begin_backup_restore_core, finish_backup_export_core,
    finish_backup_restore_core, read_backup_export_chunk_core, validate_chunk_size,
};
use crate::commands_backup::{
    BackupExportInput, export_backup_core, inspect_backup_core, restore_backup_core,
};
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_blobs::override_ref;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, usize_to_u32, validate_opt_non_empty,
};
use crate::session_state::{InstalledBlobEncryption, WasmEngineState};

fn usize_to_u64(v: usize) -> u64 {
    u64::try_from(v).unwrap_or(u64::MAX)
}

impl BeginBackupExportOutcome {
    fn into_proto(self) -> BeginBackupExportResponse {
        BeginBackupExportResponse {
            session_id: self.session_id,
            file_name: self.file_name,
            total_bytes: self.total_bytes,
            chunk_size_bytes: usize_to_u32(self.chunk_size_bytes),
            chunk_count: usize_to_u32(self.chunk_count),
            table_count: self.table_count,
            row_count: self.row_count,
            blob_count: self.blob_count,
            blob_bytes: self.blob_bytes,
        }
    }
}

impl ReadBackupExportChunkOutcome {
    fn into_proto(self, session_id: String) -> ReadBackupExportChunkResponse {
        ReadBackupExportChunkResponse {
            session_id,
            chunk_index: usize_to_u32(self.chunk_index),
            data: self.bytes,
            byte_length: usize_to_u32(self.byte_length),
            bytes_read: self.bytes_read,
            total_bytes: self.total_bytes,
            done: self.done,
        }
    }
}

impl FinishBackupExportOutcome {
    fn into_proto(self, session_id: String) -> FinishBackupExportResponse {
        FinishBackupExportResponse {
            session_id,
            file_name: self.file_name,
            total_bytes: self.total_bytes,
            bytes_read: self.bytes_read,
            completed: self.completed,
        }
    }
}

impl AppendBackupRestoreChunkOutcome {
    fn into_proto(self, session_id: String) -> AppendBackupRestoreChunkResponse {
        AppendBackupRestoreChunkResponse {
            session_id,
            chunk_index: usize_to_u32(self.chunk_index),
            byte_length: usize_to_u32(self.byte_length),
            total_bytes_received: self.total_bytes_received,
        }
    }
}

fn opt_u32_to_usize(v: Option<u32>) -> Result<Option<usize>, EngineProtoError> {
    v.map(|n| {
        usize::try_from(n)
            .map_err(|_| EngineProtoError::invalid_argument("chunkIndex exceeds platform usize"))
    })
    .transpose()
}

fn resolve_enc(
    state: &WasmEngineState,
    encryption: Option<&BlobEncryptionOverride>,
) -> Result<InstalledBlobEncryption, EngineProtoError> {
    state
        .resolve_blob_encryption_raw(override_ref(encryption))
        .map_err(EngineProtoError::from_cmd_err)
}

trait ExportRequestFields {
    fn password(&self) -> Option<&str>;
    fn allow_unencrypted(&self) -> bool;
    fn include_blobs(&self) -> Option<bool>;
    fn kdf_iterations(&self) -> Option<u32>;
    fn database_id(&self) -> Option<&str>;
    fn signing_fingerprint(&self) -> Option<&str>;
    fn user_agent(&self) -> Option<&str>;
    fn encryption(&self) -> Option<&BlobEncryptionOverride>;
}

macro_rules! impl_export_request_fields {
    ($($ty:ty),+ $(,)?) => {
        $(impl ExportRequestFields for $ty {
            fn password(&self) -> Option<&str> { self.password.as_deref() }
            fn allow_unencrypted(&self) -> bool { self.allow_unencrypted }
            fn include_blobs(&self) -> Option<bool> { self.include_blobs }
            fn kdf_iterations(&self) -> Option<u32> { self.kdf_iterations }
            fn database_id(&self) -> Option<&str> { self.database_id.as_deref() }
            fn signing_fingerprint(&self) -> Option<&str> { self.signing_fingerprint.as_deref() }
            fn user_agent(&self) -> Option<&str> { self.user_agent.as_deref() }
            fn encryption(&self) -> Option<&BlobEncryptionOverride> { self.encryption.as_ref() }
        })+
    };
}

impl_export_request_fields!(ExportBackupRequest, BeginBackupExportRequest);

fn parse_export_req<'a, R: ExportRequestFields>(
    state: &WasmEngineState,
    req: &'a R,
) -> Result<(InstalledBlobEncryption, BackupExportInput<'a>), EngineProtoError> {
    let input = BackupExportInput {
        password: validate_opt_non_empty(req.password(), "password")?,
        allow_unencrypted: req.allow_unencrypted(),
        include_blobs: req.include_blobs().unwrap_or(true),
        kdf_iterations: req.kdf_iterations(),
        database_id: validate_opt_non_empty(req.database_id(), "databaseId")?.map(str::to_owned),
        signing_fingerprint: validate_opt_non_empty(
            req.signing_fingerprint(),
            "signingFingerprint",
        )?
        .map(str::to_owned),
        user_agent: validate_opt_non_empty(req.user_agent(), "userAgent")?.map(str::to_owned),
    };
    Ok((resolve_enc(state, req.encryption())?, input))
}

struct FinalizedRestore {
    table_count: u64,
    row_count: u64,
    restored_blob_count: u64,
    rebuilt_fts_tables: u64,
    dropped_move_count: u64,
    dropped_file_count: u64,
    signing_fingerprint: Option<String>,
}

macro_rules! into_restore_resp {
    ($resp:ident, $fin:expr) => {{
        let fin: FinalizedRestore = $fin;
        $resp {
            table_count: fin.table_count,
            row_count: fin.row_count,
            restored_blob_count: fin.restored_blob_count,
            rebuilt_fts_tables: fin.rebuilt_fts_tables,
            dropped_move_count: fin.dropped_move_count,
            dropped_file_count: fin.dropped_file_count,
            signing_fingerprint: fin.signing_fingerprint,
        }
    }};
}

fn finalize_restore<H: EngineHostCallbacks>(
    host: &H,
    state: &mut WasmEngineState,
    restored: RestoreLocalBackupResult,
) -> FinalizedRestore {
    state.note_restore(host);
    state.bump_slices(&SliceId::ALL);
    FinalizedRestore {
        table_count: restored.manifest.summary.table_count,
        row_count: restored.manifest.summary.row_count,
        restored_blob_count: usize_to_u64(restored.restored_blob_count),
        rebuilt_fts_tables: usize_to_u64(restored.rebuilt_fts_tables),
        dropped_move_count: usize_to_u64(restored.dropped_move_count),
        dropped_file_count: usize_to_u64(restored.dropped_file_count),
        signing_fingerprint: restored.manifest.source.signing_fingerprint,
    }
}

impl<H: EngineHostCallbacks> EngineBackupServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn export_backup(
        &mut self,
        request: ExportBackupRequest,
    ) -> Result<ExportBackupResponse, Self::Error> {
        let (enc, input) = parse_export_req(self.state, &request)?;
        let exported =
            export_backup_core(self.host, &enc, input).map_err(EngineProtoError::from_cmd_err)?;
        Ok(ExportBackupResponse {
            file_name: exported.file_name,
            archive: exported.bytes,
            table_count: exported.manifest.summary.table_count,
            row_count: exported.manifest.summary.row_count,
            blob_count: exported.manifest.summary.blob_count,
            blob_bytes: exported.manifest.summary.blob_bytes,
        })
    }

    fn inspect_backup(
        &mut self,
        request: InspectBackupRequest,
    ) -> Result<InspectBackupResponse, Self::Error> {
        let password = validate_opt_non_empty(request.password.as_deref(), "password")?;
        let (hdr, manifest) = inspect_backup_core(&request.archive, password)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(InspectBackupResponse {
            format: manifest.format,
            version: u32::from(manifest.version),
            encrypted: hdr.encrypted,
            created_at: manifest.created_at,
            signing_fingerprint: manifest.source.signing_fingerprint,
            table_count: manifest.summary.table_count,
            row_count: manifest.summary.row_count,
            blob_count: manifest.summary.blob_count,
            blob_bytes: manifest.summary.blob_bytes,
        })
    }

    fn restore_backup(
        &mut self,
        request: RestoreBackupRequest,
    ) -> Result<RestoreBackupResponse, Self::Error> {
        let password = validate_opt_non_empty(request.password.as_deref(), "password")?;
        let trust_domain = validate_opt_non_empty(request.trust_domain.as_deref(), "trustDomain")?;
        let enc = resolve_enc(self.state, request.encryption.as_ref())?;
        let restored = restore_backup_core(
            self.host,
            &enc,
            &request.archive,
            password,
            request.allow_unencrypted,
            trust_domain,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        Ok(into_restore_resp!(
            RestoreBackupResponse,
            finalize_restore(self.host, self.state, restored)
        ))
    }

    fn begin_backup_export(
        &mut self,
        request: BeginBackupExportRequest,
    ) -> Result<BeginBackupExportResponse, Self::Error> {
        let (enc, input) = parse_export_req(self.state, &request)?;
        let chunk_size = validate_chunk_size(request.chunk_size_bytes.map(u64::from))
            .map_err(EngineProtoError::from_cmd_err)?;
        let out = begin_backup_export_core(self.host, self.state, enc, input, chunk_size)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(out.into_proto())
    }

    fn read_backup_export_chunk(
        &mut self,
        request: ReadBackupExportChunkRequest,
    ) -> Result<ReadBackupExportChunkResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?.to_owned();
        let idx = opt_u32_to_usize(request.chunk_index)?;
        let out = read_backup_export_chunk_core(self.host, self.state, &sid, idx)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(out.into_proto(sid))
    }

    fn finish_backup_export(
        &mut self,
        request: FinishBackupExportRequest,
    ) -> Result<FinishBackupExportResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?.to_owned();
        let out = finish_backup_export_core(self.host, self.state, &sid)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(out.into_proto(sid))
    }

    fn begin_backup_restore(
        &mut self,
        request: BeginBackupRestoreRequest,
    ) -> Result<BeginBackupRestoreResponse, Self::Error> {
        let password = validate_opt_non_empty(request.password.as_deref(), "password")?
            .map(|s| Zeroizing::new(s.to_owned()));
        let trust_domain = validate_opt_non_empty(request.trust_domain.as_deref(), "trustDomain")?
            .map(str::to_owned);
        let enc = resolve_enc(self.state, request.encryption.as_ref())?;
        let session_id = begin_backup_restore_core(
            self.host,
            self.state,
            enc,
            password,
            request.allow_unencrypted,
            trust_domain,
            request.total_bytes,
        )
        .map_err(EngineProtoError::from_cmd_err)?;
        Ok(BeginBackupRestoreResponse { session_id })
    }

    fn append_backup_restore_chunk(
        &mut self,
        request: AppendBackupRestoreChunkRequest,
    ) -> Result<AppendBackupRestoreChunkResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?.to_owned();
        let idx = opt_u32_to_usize(request.chunk_index)?;
        let out = append_backup_restore_chunk_core(self.host, self.state, &sid, &request.data, idx)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(out.into_proto(sid))
    }

    fn finish_backup_restore(
        &mut self,
        request: FinishBackupRestoreRequest,
    ) -> Result<FinishBackupRestoreResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?;
        let password = validate_opt_non_empty(request.password.as_deref(), "password")?;
        let restored = finish_backup_restore_core(self.host, self.state, sid, password)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(into_restore_resp!(
            FinishBackupRestoreResponse,
            finalize_restore(self.host, self.state, restored)
        ))
    }

    fn abort_backup_session(
        &mut self,
        request: AbortBackupSessionRequest,
    ) -> Result<AbortBackupSessionResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?;
        let aborted = abort_backup_session_core(self.host, self.state, sid);
        Ok(AbortBackupSessionResponse {
            session_id: sid.to_owned(),
            aborted,
        })
    }
}
