//! Stateful Protobuf handlers for `EngineBlobService` and `EngineThumbnailService`.

use tearleads_client::ports::SqlRow;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailStatus as RepoThumbnailStatus, get_blob_thumbnail,
};
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, BlobInfoAttachmentKind, BlobInfoReference, BlobInfoRow,
    BlobInfoSortDirection, BlobInfoSortKey, BlobThumbnailCandidate, BlobThumbnailEntry,
    BlobThumbnailStatus, ClearBlobThumbnailsRequest, ClearBlobThumbnailsResponse,
    DeleteBlobRequest, DeleteBlobResponse, DeleteBlobThumbnailRequest, DeleteBlobThumbnailResponse,
    EngineBlobServiceHandler, EngineThumbnailServiceHandler, GetBlobThumbnailRequest,
    GetBlobThumbnailResponse, ListBlobInfoRequest, ListBlobInfoResponse,
    ListBlobsNeedingThumbnailsRequest, ListBlobsNeedingThumbnailsResponse, ReadBlobRequest,
    ReadBlobResponse, RecordBlobThumbnailRequest, RecordBlobThumbnailResponse, WriteBlobRequest,
    WriteBlobResponse,
};
use tearleads_viewmodels::slice::SliceId;

use crate::backup::commands_backup::{
    delete_blob_with_encryption, read_blob_with_encryption, write_blob_with_encryption,
};
use crate::blobs::commands_blob_info::{
    BlobInfoQueryInput, col_i64, opt_text, query_blob_info_rows,
};
use crate::blobs::commands_thumbnails::{
    clear_blob_thumbnails_core, delete_blob_thumbnail_core, list_blobs_needing_thumbnails_core,
    record_blob_thumbnail_core,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};

pub(crate) fn override_ref(encryption: Option<&BlobEncryptionOverride>) -> Option<(&[u8], &str)> {
    encryption.map(|enc| (enc.blob_key.as_slice(), enc.blob_namespace.as_str()))
}

fn encode_proto_reference(row: &SqlRow) -> BlobInfoReference {
    let attachment_kind = match opt_text(row, "attachment_kind").as_deref() {
        Some("pending") => BlobInfoAttachmentKind::Pending,
        _ => BlobInfoAttachmentKind::Local,
    };
    BlobInfoReference {
        attachment_kind: attachment_kind.into(),
        blob_id: opt_text(row, "blob_id"),
        byte_length: col_i64(row, "byte_length"),
        container_id: opt_text(row, "container_id"),
        created_at: opt_text(row, "created_at"),
        document_icon: opt_text(row, "document_icon"),
        document_id: opt_text(row, "document_id"),
        document_kind: opt_text(row, "document_kind"),
        document_title: opt_text(row, "document_title"),
        local_id: opt_text(row, "local_id").unwrap_or_default(),
        mime_type: opt_text(row, "mime_type"),
        name: opt_text(row, "name"),
        slot_id: opt_text(row, "slot_id").unwrap_or_default(),
        storage_key: opt_text(row, "storage_key").unwrap_or_default(),
        updated_at: opt_text(row, "updated_at"),
    }
}

fn map_repo_err(err: RepoError) -> EngineProtoError {
    EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err))
}

fn map_repo_thumbnail_status(status: RepoThumbnailStatus) -> BlobThumbnailStatus {
    match status {
        RepoThumbnailStatus::Ready => BlobThumbnailStatus::Ready,
        RepoThumbnailStatus::Unrenderable => BlobThumbnailStatus::Unrenderable,
        RepoThumbnailStatus::Retryable => BlobThumbnailStatus::Retryable,
    }
}

fn prepare_blob_op<'a>(
    state: &crate::session_state::WasmEngineState,
    raw_key: &'a str,
    encryption: Option<&BlobEncryptionOverride>,
) -> Result<(&'a str, crate::session_state::InstalledBlobEncryption), EngineProtoError> {
    let storage_key = require_non_empty(raw_key, "storageKey")?;
    let enc = state
        .resolve_blob_encryption_raw(override_ref(encryption))
        .map_err(EngineProtoError::from_cmd_err)?;
    Ok((storage_key, enc))
}

impl<H: EngineHostCallbacks> EngineBlobServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn write_blob(&mut self, request: WriteBlobRequest) -> Result<WriteBlobResponse, Self::Error> {
        let (storage_key, enc) = prepare_blob_op(
            self.state,
            &request.storage_key,
            request.encryption.as_ref(),
        )?;
        let byte_length = u64::try_from(request.data.len()).unwrap_or(u64::MAX);
        write_blob_with_encryption(self.host, &enc, storage_key, &request.data)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(WriteBlobResponse {
            storage_key: storage_key.to_owned(),
            byte_length,
        })
    }

    fn read_blob(&mut self, request: ReadBlobRequest) -> Result<ReadBlobResponse, Self::Error> {
        let (storage_key, enc) = prepare_blob_op(
            self.state,
            &request.storage_key,
            request.encryption.as_ref(),
        )?;
        let data = read_blob_with_encryption(self.host, &enc, storage_key)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(ReadBlobResponse {
            storage_key: storage_key.to_owned(),
            data,
        })
    }

    fn delete_blob(
        &mut self,
        request: DeleteBlobRequest,
    ) -> Result<DeleteBlobResponse, Self::Error> {
        let (storage_key, enc) = prepare_blob_op(
            self.state,
            &request.storage_key,
            request.encryption.as_ref(),
        )?;
        delete_blob_with_encryption(self.host, &enc, storage_key)
            .map_err(EngineProtoError::from_cmd_err)?;
        Ok(DeleteBlobResponse {
            storage_key: storage_key.to_owned(),
            deleted: true,
        })
    }

    fn list_blob_info(
        &mut self,
        request: ListBlobInfoRequest,
    ) -> Result<ListBlobInfoResponse, Self::Error> {
        let sort_key =
            request
                .sort
                .as_ref()
                .and_then(|s| match BlobInfoSortKey::try_from(s.key).ok() {
                    Some(BlobInfoSortKey::MimeType) => Some("mimeType"),
                    Some(BlobInfoSortKey::ByteLength) => Some("byteLength"),
                    _ => None,
                });
        let sort_asc = request.sort.as_ref().is_some_and(|s| {
            BlobInfoSortDirection::try_from(s.direction).ok() == Some(BlobInfoSortDirection::Asc)
        });

        let page = query_blob_info_rows(
            self.host,
            &BlobInfoQueryInput {
                query: request.query.as_deref().unwrap_or(""),
                limit: request.limit.unwrap_or(200),
                offset: request.offset.unwrap_or(0),
                sort_key,
                sort_asc,
            },
        )
        .map_err(EngineProtoError::from_cmd_err)?;

        let rows = page
            .rows
            .into_iter()
            .map(|(row, refs)| BlobInfoRow {
                blob_id: opt_text(&row, "blob_id"),
                byte_length: col_i64(&row, "byte_length"),
                created_at: opt_text(&row, "created_at"),
                document_count: col_i64(&row, "document_count"),
                key: opt_text(&row, "blob_key").unwrap_or_default(),
                mime_type: opt_text(&row, "mime_type"),
                name: opt_text(&row, "name"),
                organization_id: opt_text(&row, "organization_id"),
                reference_count: col_i64(&row, "reference_count"),
                references: refs.iter().map(encode_proto_reference).collect(),
                storage_key: opt_text(&row, "storage_key").unwrap_or_default(),
                updated_at: opt_text(&row, "updated_at"),
            })
            .collect();

        Ok(ListBlobInfoResponse {
            rows,
            total_count: page.total_count,
        })
    }
}

impl<H: EngineHostCallbacks> EngineThumbnailServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn get_blob_thumbnail(
        &mut self,
        request: GetBlobThumbnailRequest,
    ) -> Result<GetBlobThumbnailResponse, Self::Error> {
        let storage_key = require_non_empty(&request.storage_key, "storageKey")?;
        let mut storage = HostStoragePort::new(self.host);
        let found = get_blob_thumbnail(&mut storage, storage_key).map_err(map_repo_err)?;
        let thumbnail = found.map(|row| BlobThumbnailEntry {
            storage_key: row.storage_key,
            status: map_repo_thumbnail_status(row.status).into(),
            mime_type: row.mime_type,
            renderer_version: row.renderer_version,
            attempt_count: row.attempt_count,
            next_retry_at_ms: row.next_retry_at_ms,
        });
        Ok(GetBlobThumbnailResponse { thumbnail })
    }

    fn record_blob_thumbnail(
        &mut self,
        request: RecordBlobThumbnailRequest,
    ) -> Result<RecordBlobThumbnailResponse, Self::Error> {
        let storage_key = require_non_empty(&request.storage_key, "storageKey")?;
        let status = match BlobThumbnailStatus::try_from(request.status).ok() {
            Some(BlobThumbnailStatus::Ready) => RepoThumbnailStatus::Ready,
            Some(BlobThumbnailStatus::Unrenderable) => RepoThumbnailStatus::Unrenderable,
            Some(BlobThumbnailStatus::Retryable) => RepoThumbnailStatus::Retryable,
            _ => {
                return Err(EngineProtoError::invalid_argument(format!(
                    "unsupported thumbnail status '{}'",
                    request.status
                )));
            }
        };
        let mime_type =
            validate_opt_non_empty(request.mime_type.as_deref(), "mimeType")?.map(str::to_owned);
        let renderer_version = request.renderer_version.unwrap_or(0);
        let record =
            record_blob_thumbnail_core(self.host, storage_key, status, mime_type, renderer_version)
                .map_err(EngineProtoError::from_cmd_err)?;
        self.state
            .bump_slices(&[SliceId::Explorer, SliceId::DocumentSession]);
        Ok(RecordBlobThumbnailResponse {
            storage_key: record.storage_key,
            status: map_repo_thumbnail_status(record.status).into(),
            mime_type: record.mime_type,
            renderer_version: record.renderer_version,
            attempt_count: record.attempt_count,
            next_retry_at_ms: record.next_retry_at_ms,
        })
    }

    fn delete_blob_thumbnail(
        &mut self,
        request: DeleteBlobThumbnailRequest,
    ) -> Result<DeleteBlobThumbnailResponse, Self::Error> {
        let storage_key = require_non_empty(&request.storage_key, "storageKey")?;
        let outcome = delete_blob_thumbnail_core(self.host, storage_key);
        if outcome.changed {
            self.state
                .bump_slices(&[SliceId::Explorer, SliceId::DocumentSession]);
        }
        let deleted = outcome.result.map_err(EngineProtoError::from_cmd_err)?;
        Ok(DeleteBlobThumbnailResponse {
            storage_key: storage_key.to_owned(),
            deleted,
        })
    }

    fn clear_blob_thumbnails(
        &mut self,
        _request: ClearBlobThumbnailsRequest,
    ) -> Result<ClearBlobThumbnailsResponse, Self::Error> {
        let outcome = clear_blob_thumbnails_core(self.host);
        if outcome.changed {
            self.state
                .bump_slices(&[SliceId::Explorer, SliceId::DocumentSession]);
        }
        let cleared_count = outcome.result.map_err(EngineProtoError::from_cmd_err)?;
        Ok(ClearBlobThumbnailsResponse { cleared_count })
    }

    fn list_blobs_needing_thumbnails(
        &mut self,
        request: ListBlobsNeedingThumbnailsRequest,
    ) -> Result<ListBlobsNeedingThumbnailsResponse, Self::Error> {
        let after = validate_opt_non_empty(request.after.as_deref(), "after")?;
        let limit = match request.limit {
            None => 100_usize,
            Some(0) => {
                return Err(EngineProtoError::invalid_argument(
                    "optional field 'limit' must be at least 1",
                ));
            }
            Some(n) => usize::try_from(n).unwrap_or(1000).min(1000),
        };
        let renderer_version = request.renderer_version.unwrap_or(0);
        let (candidates, total_count) =
            list_blobs_needing_thumbnails_core(self.host, after, limit, renderer_version)
                .map_err(EngineProtoError::from_cmd_err)?;
        Ok(ListBlobsNeedingThumbnailsResponse {
            candidates: candidates
                .into_iter()
                .map(|c| BlobThumbnailCandidate {
                    storage_key: c.storage_key,
                    mime_type: c.mime_type,
                    byte_length: c.byte_length,
                })
                .collect(),
            total_count,
        })
    }
}
