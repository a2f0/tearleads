//! Device-local attachment thumbnail outcome commands (`getBlobThumbnail`,
//! `recordBlobThumbnail`, `deleteBlobThumbnail`, `listBlobsNeedingThumbnails`).

use serde_json::{Value, json};
use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailRecord, BlobThumbnailStatus, count_blobs_needing_thumbnails,
    delete_blob_thumbnail, get_blob_thumbnail, list_blobs_needing_thumbnails,
    record_blob_thumbnail,
};

use crate::commands::{opt_limit, opt_str, req_str};
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};

#[inline(never)]
pub(crate) fn cmd_get_blob_thumbnail<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let storage_key = req_str(params, "storageKey")?;
    let mut storage = HostStoragePort::new(host);
    let found =
        get_blob_thumbnail(&mut storage, storage_key).map_err(|e| ("repo_error", e.to_string()))?;
    let encoded = found.map(|row| {
        json!({
            "storageKey": row.storage_key,
            "status": row.status.as_str(),
            "mimeType": row.mime_type,
        })
    });
    Ok(json!({ "thumbnail": encoded }))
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
    if status == BlobThumbnailStatus::Ready && mime_type.is_none() {
        return Err((
            "invalid_params",
            "'mimeType' is required when recording status 'ready'".to_owned(),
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
    record_blob_thumbnail(&mut storage, &record).map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({
        "storageKey": record.storage_key,
        "status": record.status.as_str(),
        "mimeType": record.mime_type,
    }))
}

#[inline(never)]
pub(crate) fn cmd_delete_blob_thumbnail<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let storage_key = req_str(params, "storageKey")?;
    let mut storage = HostStoragePort::new(host);
    let deleted = delete_blob_thumbnail(&mut storage, storage_key)
        .map_err(|e| ("repo_error", e.to_string()))?;
    Ok(json!({
        "storageKey": storage_key,
        "deleted": deleted,
    }))
}

#[inline(never)]
pub(crate) fn cmd_list_blobs_needing_thumbnails<H: EngineHostCallbacks>(
    host: &H,
    params: &Value,
) -> Result<Value, (&'static str, String)> {
    let after = opt_str(params, "after")?;
    let limit = opt_limit(params, "limit", 100, 1000)?;
    let mut storage = HostStoragePort::new(host);
    let total_count =
        count_blobs_needing_thumbnails(&mut storage).map_err(|e| ("repo_error", e.to_string()))?;
    let candidates = list_blobs_needing_thumbnails(&mut storage, after, limit)
        .map_err(|e| ("repo_error", e.to_string()))?;
    let encoded: Vec<Value> = candidates
        .into_iter()
        .map(|c| {
            json!({
                "storageKey": c.storage_key,
                "mimeType": c.mime_type,
            })
        })
        .collect();
    Ok(json!({
        "candidates": encoded,
        "totalCount": total_count,
    }))
}
