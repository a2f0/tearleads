//! Stateful Protobuf handlers for `EngineBlobService` and `EngineThumbnailService`.

use tearleads_client::ports::SqlRow;
use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailRecord, BlobThumbnailStatus as RepoThumbnailStatus,
    count_blobs_needing_thumbnails, delete_blob_thumbnail, get_blob_thumbnail,
    list_blobs_needing_thumbnails, record_blob_thumbnail,
};
use tearleads_engine::blobs::BlobStorePort as _;
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, BlobInfoAttachmentKind, BlobInfoReference, BlobInfoRow,
    BlobInfoSortDirection, BlobInfoSortKey, BlobThumbnailCandidate, BlobThumbnailEntry,
    BlobThumbnailStatus, DeleteBlobRequest, DeleteBlobResponse, DeleteBlobThumbnailRequest,
    DeleteBlobThumbnailResponse, EngineBlobServiceHandler, EngineThumbnailServiceHandler,
    GetBlobThumbnailRequest, GetBlobThumbnailResponse, ListBlobInfoRequest, ListBlobInfoResponse,
    ListBlobsNeedingThumbnailsRequest, ListBlobsNeedingThumbnailsResponse, ReadBlobRequest,
    ReadBlobResponse, RecordBlobThumbnailRequest, RecordBlobThumbnailResponse, WriteBlobRequest,
    WriteBlobResponse,
};
use tearleads_viewmodels::slice::SliceId;
use zeroize::Zeroize as _;

use crate::commands_backup::MAX_BACKUP_ARCHIVE_BYTES;
use crate::commands_blob_info::{BlobInfoQueryInput, col_i64, opt_text, query_blob_info_rows};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};

fn override_ref(encryption: Option<&BlobEncryptionOverride>) -> Option<(&[u8], &str)> {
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

fn map_repo_thumbnail_status(status: RepoThumbnailStatus) -> BlobThumbnailStatus {
    match status {
        RepoThumbnailStatus::Ready => BlobThumbnailStatus::Ready,
        RepoThumbnailStatus::Unrenderable => BlobThumbnailStatus::Unrenderable,
    }
}

impl<H: EngineHostCallbacks> EngineBlobServiceHandler for EngineDispatchCtx<'_, H> {
    type Error = EngineProtoError;

    fn write_blob(&mut self, request: WriteBlobRequest) -> Result<WriteBlobResponse, Self::Error> {
        let storage_key = require_non_empty(&request.storage_key, "storageKey")?;
        if request.data.len() > MAX_BACKUP_ARCHIVE_BYTES {
            return Err(EngineProtoError::resource_exhausted(format!(
                "blob payload ({} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit",
                request.data.len()
            )));
        }
        let byte_length = u64::try_from(request.data.len()).unwrap_or(u64::MAX);
        let mut blobs = self
            .state
            .open_encrypted_blob_store_raw(self.host, override_ref(request.encryption.as_ref()))
            .map_err(EngineProtoError::from_cmd_err)?;
        blobs
            .write_blob(storage_key, &request.data)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::blob_err(err)))?;
        Ok(WriteBlobResponse {
            storage_key: storage_key.to_owned(),
            byte_length,
        })
    }

    fn read_blob(&mut self, request: ReadBlobRequest) -> Result<ReadBlobResponse, Self::Error> {
        let storage_key = require_non_empty(&request.storage_key, "storageKey")?;
        let mut blobs = self
            .state
            .open_encrypted_blob_store_raw(self.host, override_ref(request.encryption.as_ref()))
            .map_err(EngineProtoError::from_cmd_err)?;
        let maybe_bytes = blobs
            .read_blob(storage_key)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::blob_err(err)))?;
        let data = match maybe_bytes {
            Some(mut plain) => {
                if plain.len() > MAX_BACKUP_ARCHIVE_BYTES {
                    let len = plain.len();
                    plain.zeroize();
                    return Err(EngineProtoError::resource_exhausted(format!(
                        "blob payload ({len} bytes) exceeds {MAX_BACKUP_ARCHIVE_BYTES}-byte limit"
                    )));
                }
                Some(plain)
            }
            None => None,
        };
        Ok(ReadBlobResponse {
            storage_key: storage_key.to_owned(),
            data,
        })
    }

    fn delete_blob(
        &mut self,
        request: DeleteBlobRequest,
    ) -> Result<DeleteBlobResponse, Self::Error> {
        let storage_key = require_non_empty(&request.storage_key, "storageKey")?;
        let mut blobs = self
            .state
            .open_encrypted_blob_store_raw(self.host, override_ref(request.encryption.as_ref()))
            .map_err(EngineProtoError::from_cmd_err)?;
        blobs
            .delete_blob(storage_key)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::blob_err(err)))?;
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
        let found = get_blob_thumbnail(&mut storage, storage_key)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let thumbnail = found.map(|row| BlobThumbnailEntry {
            storage_key: row.storage_key,
            status: map_repo_thumbnail_status(row.status).into(),
            mime_type: row.mime_type,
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
            _ => {
                return Err(EngineProtoError::invalid_argument(format!(
                    "unsupported thumbnail status '{}'",
                    request.status
                )));
            }
        };
        let mime_type =
            validate_opt_non_empty(request.mime_type.as_deref(), "mimeType")?.map(str::to_owned);
        if status == RepoThumbnailStatus::Ready && mime_type.is_none() {
            return Err(EngineProtoError::invalid_argument(
                "'mimeType' is required when recording status 'ready'",
            ));
        }
        let record = BlobThumbnailRecord {
            storage_key: storage_key.to_owned(),
            status,
            mime_type: if status == RepoThumbnailStatus::Ready {
                mime_type
            } else {
                None
            },
        };
        let mut storage = HostStoragePort::new(self.host);
        record_blob_thumbnail(&mut storage, &record)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        self.state
            .bump_slices(&[SliceId::Explorer, SliceId::DocumentSession]);
        Ok(RecordBlobThumbnailResponse {
            storage_key: record.storage_key,
            status: map_repo_thumbnail_status(record.status).into(),
            mime_type: record.mime_type,
        })
    }

    fn delete_blob_thumbnail(
        &mut self,
        request: DeleteBlobThumbnailRequest,
    ) -> Result<DeleteBlobThumbnailResponse, Self::Error> {
        let storage_key = require_non_empty(&request.storage_key, "storageKey")?;
        let mut storage = HostStoragePort::new(self.host);
        let deleted = delete_blob_thumbnail(&mut storage, storage_key)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        self.state
            .bump_slices(&[SliceId::Explorer, SliceId::DocumentSession]);
        Ok(DeleteBlobThumbnailResponse {
            storage_key: storage_key.to_owned(),
            deleted,
        })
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
        let mut storage = HostStoragePort::new(self.host);
        let total_count = count_blobs_needing_thumbnails(&mut storage)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        let candidates = list_blobs_needing_thumbnails(&mut storage, after, limit)
            .map_err(|err| EngineProtoError::from_cmd_err(crate::cmd_errors::repo_err(err)))?;
        Ok(ListBlobsNeedingThumbnailsResponse {
            candidates: candidates
                .into_iter()
                .map(|c| BlobThumbnailCandidate {
                    storage_key: c.storage_key,
                    mime_type: c.mime_type,
                })
                .collect(),
            total_count,
        })
    }
}
