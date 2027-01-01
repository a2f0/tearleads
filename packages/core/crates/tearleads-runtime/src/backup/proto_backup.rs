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

use crate::backup::backup_stream_ops::{
    AppendBackupRestoreChunkOutcome, BeginBackupExportOutcome, FinishBackupExportOutcome,
    ReadBackupExportChunkOutcome, abort_backup_session_core, append_backup_restore_chunk_core,
    begin_backup_export_core, begin_backup_restore_core, finish_backup_export_core,
    finish_backup_restore_core, read_backup_export_chunk_core, validate_chunk_size,
};
use crate::backup::commands_backup::{
    BackupExportInput, export_backup_core, inspect_backup_core, restore_backup_core,
};
use crate::blobs::proto_blobs::override_ref;
use crate::host_bridge::EngineHostCallbacks;
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, usize_to_u32, usize_to_u64,
    validate_opt_non_empty,
};
use crate::session_state::{InstalledBlobEncryption, WasmEngineState};
use tearleads_proto::message_from;

impl BeginBackupExportOutcome {
    fn into_proto(self) -> BeginBackupExportResponse {
        message_from!(self => BeginBackupExportResponse {
            session_id, file_name, total_bytes,
            chunk_size_bytes: usize_to_u32(self.chunk_size_bytes),
            chunk_count: usize_to_u32(self.chunk_count),
            table_count, row_count, blob_count, blob_bytes,
        })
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
        message_from!(self => FinishBackupExportResponse {
            session_id: session_id,
            file_name, total_bytes, bytes_read, completed,
        })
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
        .map_err(EngineProtoError::from)
}

struct RawExportFields<'a> {
    password: Option<&'a str>,
    allow_unencrypted: bool,
    include_blobs: Option<bool>,
    kdf_iterations: Option<u32>,
    database_id: Option<&'a str>,
    signing_fingerprint: Option<&'a str>,
    user_agent: Option<&'a str>,
    encryption: Option<&'a BlobEncryptionOverride>,
}

macro_rules! raw_export_fields {
    ($req:expr) => {
        RawExportFields {
            password: $req.password.as_deref(),
            allow_unencrypted: $req.allow_unencrypted,
            include_blobs: $req.include_blobs,
            kdf_iterations: $req.kdf_iterations,
            database_id: $req.database_id.as_deref(),
            signing_fingerprint: $req.signing_fingerprint.as_deref(),
            user_agent: $req.user_agent.as_deref(),
            encryption: $req.encryption.as_ref(),
        }
    };
}

#[inline(never)]
fn parse_export_req<'a>(
    state: &WasmEngineState,
    req: &RawExportFields<'a>,
) -> Result<(InstalledBlobEncryption, BackupExportInput<'a>), EngineProtoError> {
    let input = BackupExportInput {
        password: validate_opt_non_empty(req.password, "password")?,
        allow_unencrypted: req.allow_unencrypted,
        include_blobs: req.include_blobs.unwrap_or(true),
        kdf_iterations: req.kdf_iterations,
        database_id: validate_opt_non_empty(req.database_id, "databaseId")?.map(str::to_owned),
        signing_fingerprint: validate_opt_non_empty(req.signing_fingerprint, "signingFingerprint")?
            .map(str::to_owned),
        user_agent: validate_opt_non_empty(req.user_agent, "userAgent")?.map(str::to_owned),
    };
    Ok((resolve_enc(state, req.encryption)?, input))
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
    message_from!(restored => FinalizedRestore {
        table_count: restored.manifest.summary.table_count,
        row_count: restored.manifest.summary.row_count,
        signing_fingerprint: restored.manifest.source.signing_fingerprint;
        usize_to_u64(
            restored_blob_count, rebuilt_fts_tables, dropped_move_count, dropped_file_count,
        )
    })
}

impl<H: EngineHostCallbacks> EngineBackupServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn export_backup(
        &mut self,
        request: ExportBackupRequest,
    ) -> Result<ExportBackupResponse, Self::Error> {
        let (enc, input) = parse_export_req(self.state, &raw_export_fields!(request))?;
        let exported = export_backup_core(self.host, &enc, input)?;
        Ok(
            message_from!(exported.manifest.summary => ExportBackupResponse {
                file_name: exported.file_name,
                archive: exported.bytes,
                table_count, row_count, blob_count, blob_bytes,
            }),
        )
    }

    fn inspect_backup(
        &mut self,
        request: InspectBackupRequest,
    ) -> Result<InspectBackupResponse, Self::Error> {
        let password = validate_opt_non_empty(request.password.as_deref(), "password")?;
        let (hdr, manifest) = inspect_backup_core(&request.archive, password)?;
        Ok(message_from!(manifest.summary => InspectBackupResponse {
            format: manifest.format,
            version: u32::from(manifest.version),
            encrypted: hdr.encrypted,
            created_at: manifest.created_at,
            signing_fingerprint: manifest.source.signing_fingerprint,
            table_count, row_count, blob_count, blob_bytes,
        }))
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
        )?;
        Ok(into_restore_resp!(
            RestoreBackupResponse,
            finalize_restore(self.host, self.state, restored)
        ))
    }

    fn begin_backup_export(
        &mut self,
        request: BeginBackupExportRequest,
    ) -> Result<BeginBackupExportResponse, Self::Error> {
        let (enc, input) = parse_export_req(self.state, &raw_export_fields!(request))?;
        let chunk_size = validate_chunk_size(request.chunk_size_bytes.map(u64::from))?;
        let out = begin_backup_export_core(self.host, self.state, enc, input, chunk_size)?;
        Ok(out.into_proto())
    }

    fn read_backup_export_chunk(
        &mut self,
        request: ReadBackupExportChunkRequest,
    ) -> Result<ReadBackupExportChunkResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?.to_owned();
        let idx = opt_u32_to_usize(request.chunk_index)?;
        let out = read_backup_export_chunk_core(self.host, self.state, &sid, idx)?;
        Ok(out.into_proto(sid))
    }

    fn finish_backup_export(
        &mut self,
        request: FinishBackupExportRequest,
    ) -> Result<FinishBackupExportResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?.to_owned();
        let out = finish_backup_export_core(self.host, self.state, &sid)?;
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
        )?;
        Ok(BeginBackupRestoreResponse { session_id })
    }

    fn append_backup_restore_chunk(
        &mut self,
        request: AppendBackupRestoreChunkRequest,
    ) -> Result<AppendBackupRestoreChunkResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?.to_owned();
        let idx = opt_u32_to_usize(request.chunk_index)?;
        let out =
            append_backup_restore_chunk_core(self.host, self.state, &sid, &request.data, idx)?;
        Ok(out.into_proto(sid))
    }

    fn finish_backup_restore(
        &mut self,
        request: FinishBackupRestoreRequest,
    ) -> Result<FinishBackupRestoreResponse, Self::Error> {
        let sid = require_non_empty(&request.session_id, "sessionId")?;
        let password = validate_opt_non_empty(request.password.as_deref(), "password")?;
        let restored = finish_backup_restore_core(self.host, self.state, sid, password)?;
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
