//! Device-local attachment thumbnail outcome commands (`getBlobThumbnail`,
//! `recordBlobThumbnail`, `deleteBlobThumbnail`, `listBlobsNeedingThumbnails`).

use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailCandidate, BlobThumbnailRecord, BlobThumbnailStatus,
    count_blobs_needing_thumbnails, list_blobs_needing_thumbnails, record_blob_thumbnail,
};

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

pub(crate) fn record_blob_thumbnail_core<H: EngineHostCallbacks>(
    host: &H,
    storage_key: &str,
    status: BlobThumbnailStatus,
    mime_type: Option<String>,
) -> Result<BlobThumbnailRecord, (&'static str, String)> {
    if status == BlobThumbnailStatus::Ready && mime_type.is_none() {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "'mimeType' is required when recording status 'ready'",
        ));
    }
    let record = BlobThumbnailRecord {
        storage_key: storage_key.to_owned(),
        status,
        mime_type: if status == BlobThumbnailStatus::Ready {
            mime_type
        } else {
            None
        },
    };
    let mut storage = HostStoragePort::new(host);
    record_blob_thumbnail(&mut storage, &record).map_err(crate::cmd_errors::repo_err)?;
    Ok(record)
}

pub(crate) fn list_blobs_needing_thumbnails_core<H: EngineHostCallbacks>(
    host: &H,
    after: Option<&str>,
    limit: usize,
) -> Result<(Vec<BlobThumbnailCandidate>, u64), (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let total_count =
        count_blobs_needing_thumbnails(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    let candidates = list_blobs_needing_thumbnails(&mut storage, after, limit)
        .map_err(crate::cmd_errors::repo_err)?;
    Ok((candidates, total_count))
}

#[cfg(not(target_arch = "wasm32"))]
mod json_cmds {
    use serde_json::{Value, json};
    use tearleads_client::repos::blob_thumbnails::{
        BlobThumbnailRecord, BlobThumbnailStatus, delete_blob_thumbnail, get_blob_thumbnail,
    };

    use super::{list_blobs_needing_thumbnails_core, record_blob_thumbnail_core};
    use crate::commands::{opt_limit, opt_str, req_str};
    use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

    fn encode_thumbnail(row: &BlobThumbnailRecord) -> Value {
        json!({
            "storageKey": row.storage_key,
            "status": row.status.as_str(),
            "mimeType": row.mime_type,
        })
    }

    #[inline(never)]
    pub(crate) fn cmd_get_blob_thumbnail<H: EngineHostCallbacks>(
        host: &H,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let storage_key = req_str(params, "storageKey")?;
        let mut storage = HostStoragePort::new(host);
        let found =
            get_blob_thumbnail(&mut storage, storage_key).map_err(crate::cmd_errors::repo_err)?;
        Ok(json!({ "thumbnail": found.as_ref().map(encode_thumbnail) }))
    }

    #[inline(never)]
    pub(crate) fn cmd_record_blob_thumbnail<H: EngineHostCallbacks>(
        host: &H,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let storage_key = req_str(params, "storageKey")?;
        let status_raw = req_str(params, "status")?;
        let status = match status_raw {
            "ready" => BlobThumbnailStatus::Ready,
            "unrenderable" => BlobThumbnailStatus::Unrenderable,
            other => {
                return Err((
                    "invalid_params",
                    format!("unsupported thumbnail status '{other}'"),
                ));
            }
        };
        let mime_type = opt_str(params, "mimeType")?.map(str::to_owned);
        let record = record_blob_thumbnail_core(host, storage_key, status, mime_type)?;
        Ok(encode_thumbnail(&record))
    }

    #[inline(never)]
    pub(crate) fn cmd_delete_blob_thumbnail<H: EngineHostCallbacks>(
        host: &H,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let storage_key = req_str(params, "storageKey")?;
        let mut storage = HostStoragePort::new(host);
        let deleted = delete_blob_thumbnail(&mut storage, storage_key)
            .map_err(crate::cmd_errors::repo_err)?;
        Ok(json!({ "storageKey": storage_key, "deleted": deleted }))
    }

    #[inline(never)]
    pub(crate) fn cmd_list_blobs_needing_thumbnails<H: EngineHostCallbacks>(
        host: &H,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let after = opt_str(params, "after")?;
        let limit = opt_limit(params, "limit", 100, 1000)?;
        let (candidates, total_count) = list_blobs_needing_thumbnails_core(host, after, limit)?;
        let encoded: Vec<Value> = candidates
            .into_iter()
            .map(|c| json!({ "storageKey": c.storage_key, "mimeType": c.mime_type }))
            .collect();
        Ok(json!({ "candidates": encoded, "totalCount": total_count }))
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use json_cmds::{
    cmd_delete_blob_thumbnail, cmd_get_blob_thumbnail, cmd_list_blobs_needing_thumbnails,
    cmd_record_blob_thumbnail,
};
