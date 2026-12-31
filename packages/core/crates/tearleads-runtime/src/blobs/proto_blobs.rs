//! Stateful Protobuf handlers for `EngineBlobService` and `EngineThumbnailService`.

use tearleads_client::ports::SqlRow;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::blob_attribution::{
    BlobVerifiedAttributionRecord, list_blob_verified_attribution_by_blob_ids,
    list_blob_verified_attribution_for_document,
};
use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailStatus as RepoThumbnailStatus, get_blob_thumbnail,
};
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_proto::engine::v1::{
    BlobEncryptionOverride, BlobInfoAttachmentKind, BlobInfoReference, BlobInfoRow,
    BlobInfoSortDirection, BlobInfoSortKey, BlobThumbnailCandidate, BlobThumbnailEntry,
    BlobThumbnailStatus, ClearBlobThumbnailsRequest, ClearBlobThumbnailsResponse,
    DeleteBlobRequest, DeleteBlobResponse, DeleteBlobThumbnailRequest, DeleteBlobThumbnailResponse,
    EngineBlobServiceHandler, EngineThumbnailServiceHandler, GetBlobThumbnailRequest,
    GetBlobThumbnailResponse, ListBlobAttributionRequest, ListBlobAttributionResponse,
    ListBlobInfoRequest, ListBlobInfoResponse, ListBlobsNeedingThumbnailsRequest,
    ListBlobsNeedingThumbnailsResponse, ReadBlobRequest, ReadBlobResponse,
    RecordBlobThumbnailRequest, RecordBlobThumbnailResponse, WriteBlobRequest, WriteBlobResponse,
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
use crate::blobs::proto_provenance::{
    encode_blob_attribution_event_proto, find_latest_bind_for_reference,
};
use crate::documents::proto_documents_attribution::{
    load_own_device_label_map, resolve_device_label,
};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::proto_dispatch::{
    EngineDispatchCtx, EngineProtoError, require_non_empty, validate_opt_non_empty,
};

pub(crate) fn override_ref(encryption: Option<&BlobEncryptionOverride>) -> Option<(&[u8], &str)> {
    encryption.map(|enc| (enc.blob_key.as_slice(), enc.blob_namespace.as_str()))
}

fn encode_proto_reference(
    row: &SqlRow,
    blob_events: &[BlobVerifiedAttributionRecord],
    own_user_id: &str,
    device_labels: &StringMap<String>,
) -> BlobInfoReference {
    let attachment_kind = match opt_text(row, "attachment_kind").as_deref() {
        Some("pending") => BlobInfoAttachmentKind::Pending,
        _ => BlobInfoAttachmentKind::Local,
    };
    let document_id = opt_text(row, "document_id");
    let local_id = opt_text(row, "local_id").unwrap_or_default();
    let slot_id = opt_text(row, "slot_id").unwrap_or_default();
    let matched =
        find_latest_bind_for_reference(blob_events, document_id.as_deref(), &local_id, &slot_id);
    let uploader = matched.and_then(|ev| ev.uploader.as_ref());
    BlobInfoReference {
        attachment_kind: attachment_kind.into(),
        blob_id: opt_text(row, "blob_id"),
        byte_length: col_i64(row, "byte_length"),
        container_id: opt_text(row, "container_id"),
        created_at: opt_text(row, "created_at"),
        document_icon: opt_text(row, "document_icon"),
        document_id,
        document_kind: opt_text(row, "document_kind"),
        document_title: opt_text(row, "document_title"),
        local_id,
        mime_type: opt_text(row, "mime_type"),
        name: opt_text(row, "name"),
        slot_id,
        storage_key: opt_text(row, "storage_key").unwrap_or_default(),
        updated_at: opt_text(row, "updated_at"),
        binding_id: matched.map(|ev| ev.binding_id.clone()),
        previous_binding_id: matched.and_then(|ev| ev.previous_binding_id.clone()),
        binder_user_id: matched.map(|ev| ev.binder_user_id.clone()),
        binder_device_id: matched.map(|ev| ev.binder_device_id.clone()),
        binder_device_label: matched.and_then(|ev| {
            resolve_device_label(
                &ev.binder_user_id,
                &ev.binder_device_id,
                own_user_id,
                device_labels,
            )
        }),
        binder_key_fingerprint: matched.map(|ev| ev.binder_key_fingerprint.clone()),
        binder_signed_at: matched.map(|ev| ev.binder_signed_at.clone()),
        uploader_user_id: uploader.map(|u| u.user_id.clone()),
        uploader_device_id: uploader.map(|u| u.device_id.clone()),
        uploader_device_label: uploader.and_then(|u| {
            resolve_device_label(&u.user_id, &u.device_id, own_user_id, device_labels)
        }),
        uploader_key_fingerprint: uploader.map(|u| u.key_fingerprint.clone()),
        uploader_signed_at: uploader.map(|u| u.signed_at.clone()),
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
        self.state
            .bump_slices(&[SliceId::DocumentSession, SliceId::SystemMonitor]);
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
        self.state
            .bump_slices(&[SliceId::DocumentSession, SliceId::SystemMonitor]);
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

        let mut blob_id_set = StringSet::new();
        for (row, _) in &page.rows {
            if let Some(bid) = opt_text(row, "blob_id").filter(|s| !s.is_empty()) {
                blob_id_set.insert(bid);
            }
        }
        let blob_ids: Vec<String> = blob_id_set.into_iter().collect();
        let mut storage = HostStoragePort::new(self.host);
        let all_events = list_blob_verified_attribution_by_blob_ids(&mut storage, &blob_ids)
            .map_err(map_repo_err)?;
        let mut events_by_blob: StringMap<Vec<BlobVerifiedAttributionRecord>> = StringMap::new();
        for ev in all_events {
            if let Some(list) = events_by_blob.get_mut(&ev.blob_id) {
                list.push(ev);
            } else {
                let _ = events_by_blob.insert(ev.blob_id.clone(), vec![ev]);
            }
        }
        let (own_user_id, device_labels) = load_own_device_label_map(self.host, self.state);

        let rows = page
            .rows
            .into_iter()
            .map(|(row, refs)| {
                let blob_id = opt_text(&row, "blob_id");
                let blob_events = blob_id
                    .as_deref()
                    .and_then(|bid| events_by_blob.get(bid))
                    .map_or(&[][..], Vec::as_slice);
                let uploader = blob_events.iter().find_map(|ev| ev.uploader.as_ref());
                BlobInfoRow {
                    blob_id,
                    byte_length: col_i64(&row, "byte_length"),
                    created_at: opt_text(&row, "created_at"),
                    document_count: col_i64(&row, "document_count"),
                    key: opt_text(&row, "blob_key").unwrap_or_default(),
                    mime_type: opt_text(&row, "mime_type"),
                    name: opt_text(&row, "name"),
                    organization_id: opt_text(&row, "organization_id"),
                    reference_count: col_i64(&row, "reference_count"),
                    references: refs
                        .iter()
                        .map(|r| {
                            encode_proto_reference(r, blob_events, &own_user_id, &device_labels)
                        })
                        .collect(),
                    storage_key: opt_text(&row, "storage_key").unwrap_or_default(),
                    updated_at: opt_text(&row, "updated_at"),
                    uploader_user_id: uploader.map(|u| u.user_id.clone()),
                    uploader_device_id: uploader.map(|u| u.device_id.clone()),
                    uploader_device_label: uploader.and_then(|u| {
                        resolve_device_label(&u.user_id, &u.device_id, &own_user_id, &device_labels)
                    }),
                    uploader_key_fingerprint: uploader.map(|u| u.key_fingerprint.clone()),
                    uploader_signed_at: uploader.map(|u| u.signed_at.clone()),
                    attribution_events: blob_events
                        .iter()
                        .map(|ev| {
                            encode_blob_attribution_event_proto(ev, &own_user_id, &device_labels)
                        })
                        .collect(),
                }
            })
            .collect();

        Ok(ListBlobInfoResponse {
            rows,
            total_count: page.total_count,
        })
    }

    fn list_blob_attribution(
        &mut self,
        request: ListBlobAttributionRequest,
    ) -> Result<ListBlobAttributionResponse, Self::Error> {
        let blob_id = validate_opt_non_empty(request.blob_id.as_deref(), "blobId")?;
        let document_id = validate_opt_non_empty(request.document_id.as_deref(), "documentId")?;
        let local_id = validate_opt_non_empty(request.local_id.as_deref(), "localId")?;
        let mut storage = HostStoragePort::new(self.host);
        let mut records = if let Some(bid) = blob_id {
            list_blob_verified_attribution_by_blob_ids(&mut storage, &[bid.to_owned()])
                .map_err(map_repo_err)?
        } else if document_id.is_some() || local_id.is_some() {
            list_blob_verified_attribution_for_document(&mut storage, document_id, local_id)
                .map_err(map_repo_err)?
        } else {
            return Err(EngineProtoError::invalid_argument(
                "ListBlobAttribution requires at least one of blobId, documentId, or localId",
            ));
        };
        if blob_id.is_some() && (document_id.is_some() || local_id.is_some()) {
            records.retain(|rec| {
                let doc_ok = document_id.is_none_or(|did| rec.document_id == did);
                let loc_ok = local_id.is_none_or(|lid| rec.local_id.as_deref() == Some(lid));
                doc_ok && loc_ok
            });
        }
        let (own_user_id, device_labels) = load_own_device_label_map(self.host, self.state);
        Ok(ListBlobAttributionResponse {
            events: records
                .iter()
                .map(|rec| encode_blob_attribution_event_proto(rec, &own_user_id, &device_labels))
                .collect(),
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
