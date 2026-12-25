//! Device-local attachment thumbnail outcome commands (`getBlobThumbnail`,
//! `recordBlobThumbnail`, `deleteBlobThumbnail`, `clearBlobThumbnails`,
//! `listBlobsNeedingThumbnails`).

use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailCandidate, BlobThumbnailRecord, BlobThumbnailStatus, blob_thumbnail_storage_keys,
    clear_blob_thumbnails, count_blobs_needing_thumbnails, delete_blob_thumbnail,
    list_blob_thumbnail_keys, list_blobs_needing_thumbnails, record_blob_thumbnail_outcome,
};
use tearleads_engine::blobs::BlobStorePort;

use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::session_state::WasmEngineState;

fn host_now_ms_i64<H: EngineHostCallbacks>(host: &H) -> i64 {
    i64::try_from(host.now_ms()).unwrap_or(i64::MAX)
}

pub(crate) fn record_blob_thumbnail_core<H: EngineHostCallbacks>(
    host: &H,
    storage_key: &str,
    status: BlobThumbnailStatus,
    mime_type: Option<String>,
    renderer_version: u32,
) -> Result<BlobThumbnailRecord, (&'static str, String)> {
    if status == BlobThumbnailStatus::Ready && mime_type.is_none() {
        return Err(crate::cmd_errors::err_msg(
            "invalid_params",
            "'mimeType' is required when recording status 'ready'",
        ));
    }
    let mut storage = HostStoragePort::new(host);
    record_blob_thumbnail_outcome(
        &mut storage,
        storage_key,
        status,
        if status == BlobThumbnailStatus::Ready {
            mime_type
        } else {
            None
        },
        renderer_version,
        host_now_ms_i64(host),
    )
    .map_err(crate::cmd_errors::repo_err)
}

fn delete_thumbnail_blobs_best_effort<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    storage_keys: &[impl AsRef<str>],
) {
    if storage_keys.is_empty() {
        return;
    }
    if let Ok(enc) = state.resolve_blob_encryption_raw(None)
        && let Ok(mut blobs) = enc.open_store(host)
    {
        for key in storage_keys {
            for thumb_key in blob_thumbnail_storage_keys(key.as_ref()) {
                let _ = blobs.delete_blob(&thumb_key);
            }
        }
    }
}

pub(crate) fn delete_blob_thumbnail_core<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
    storage_key: &str,
) -> Result<bool, (&'static str, String)> {
    delete_thumbnail_blobs_best_effort(host, state, &[storage_key]);
    let mut storage = HostStoragePort::new(host);
    delete_blob_thumbnail(&mut storage, storage_key).map_err(crate::cmd_errors::repo_err)
}

pub(crate) fn clear_blob_thumbnails_core<H: EngineHostCallbacks>(
    host: &H,
    state: &WasmEngineState,
) -> Result<u64, (&'static str, String)> {
    let mut storage = HostStoragePort::new(host);
    let keys = list_blob_thumbnail_keys(&mut storage).map_err(crate::cmd_errors::repo_err)?;
    delete_thumbnail_blobs_best_effort(host, state, &keys);
    clear_blob_thumbnails(&mut storage).map_err(crate::cmd_errors::repo_err)
}

pub(crate) fn list_blobs_needing_thumbnails_core<H: EngineHostCallbacks>(
    host: &H,
    after: Option<&str>,
    limit: usize,
    renderer_version: u32,
) -> Result<(Vec<BlobThumbnailCandidate>, u64), (&'static str, String)> {
    let now_ms = host_now_ms_i64(host);
    let mut storage = HostStoragePort::new(host);
    let total_count = count_blobs_needing_thumbnails(&mut storage, renderer_version, now_ms)
        .map_err(crate::cmd_errors::repo_err)?;
    let candidates =
        list_blobs_needing_thumbnails(&mut storage, after, limit, renderer_version, now_ms)
            .map_err(crate::cmd_errors::repo_err)?;
    Ok((candidates, total_count))
}

#[cfg(test)]
pub(crate) use json_cmds::{
    cmd_clear_blob_thumbnails, cmd_delete_blob_thumbnail, cmd_get_blob_thumbnail,
    cmd_list_blobs_needing_thumbnails, cmd_record_blob_thumbnail,
};

#[cfg(test)]
mod json_cmds {
    use serde_json::{Value, json};
    use tearleads_client::repos::blob_thumbnails::{
        BlobThumbnailRecord, BlobThumbnailStatus, get_blob_thumbnail,
    };

    use super::{
        clear_blob_thumbnails_core, delete_blob_thumbnail_core, list_blobs_needing_thumbnails_core,
        record_blob_thumbnail_core,
    };
    use crate::commands::{opt_limit, opt_str, req_str};
    use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
    use crate::session_state::WasmEngineState;

    fn opt_renderer_version(params: &Value) -> Result<u32, (&'static str, String)> {
        match params.get("rendererVersion") {
            None | Some(Value::Null) => Ok(0),
            Some(Value::Number(num)) => num
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| {
                    (
                        "invalid_params",
                        "'rendererVersion' must be a non-negative 32-bit integer".to_owned(),
                    )
                }),
            Some(_) => Err((
                "invalid_params",
                "'rendererVersion' must be a non-negative 32-bit integer".to_owned(),
            )),
        }
    }

    fn encode_thumbnail(row: &BlobThumbnailRecord) -> Value {
        json!({
            "storageKey": row.storage_key,
            "status": row.status.as_str(),
            "mimeType": row.mime_type,
            "rendererVersion": row.renderer_version,
            "attemptCount": row.attempt_count,
            "nextRetryAtMs": row.next_retry_at_ms,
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
            "retryable" => BlobThumbnailStatus::Retryable,
            other => {
                return Err((
                    "invalid_params",
                    format!("unsupported thumbnail status '{other}'"),
                ));
            }
        };
        let mime_type = opt_str(params, "mimeType")?.map(str::to_owned);
        let renderer_version = opt_renderer_version(params)?;
        let record =
            record_blob_thumbnail_core(host, storage_key, status, mime_type, renderer_version)?;
        Ok(encode_thumbnail(&record))
    }

    #[inline(never)]
    pub(crate) fn cmd_delete_blob_thumbnail<H: EngineHostCallbacks>(
        host: &H,
        state: &WasmEngineState,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let storage_key = req_str(params, "storageKey")?;
        let deleted = delete_blob_thumbnail_core(host, state, storage_key)?;
        Ok(json!({ "storageKey": storage_key, "deleted": deleted }))
    }

    #[inline(never)]
    pub(crate) fn cmd_clear_blob_thumbnails<H: EngineHostCallbacks>(
        host: &H,
        state: &WasmEngineState,
    ) -> Result<Value, (&'static str, String)> {
        let cleared_count = clear_blob_thumbnails_core(host, state)?;
        Ok(json!({ "clearedCount": cleared_count }))
    }

    #[inline(never)]
    pub(crate) fn cmd_list_blobs_needing_thumbnails<H: EngineHostCallbacks>(
        host: &H,
        params: &Value,
    ) -> Result<Value, (&'static str, String)> {
        let after = opt_str(params, "after")?;
        let limit = opt_limit(params, "limit", 100, 1000)?;
        let renderer_version = opt_renderer_version(params)?;
        let (candidates, total_count) =
            list_blobs_needing_thumbnails_core(host, after, limit, renderer_version)?;
        let encoded: Vec<Value> = candidates
            .into_iter()
            .map(|c| {
                json!({
                    "storageKey": c.storage_key,
                    "mimeType": c.mime_type,
                    "byteLength": c.byte_length,
                })
            })
            .collect();
        Ok(json!({ "candidates": encoded, "totalCount": total_count }))
    }
}
