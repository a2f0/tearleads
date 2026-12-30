//! Device-local attachment thumbnail outcome commands (`getBlobThumbnail`,
//! `recordBlobThumbnail`, `deleteBlobThumbnail`, `clearBlobThumbnails`,
//! `listBlobsNeedingThumbnails`).

use tearleads_client::repos::blob_thumbnails::{
    BlobThumbnailCandidate, BlobThumbnailRecord, BlobThumbnailStatus, blob_thumbnail_storage_keys,
    count_blobs_needing_thumbnails, delete_blob_thumbnail, list_blob_thumbnail_keys,
    list_blobs_needing_thumbnails, mark_blob_thumbnail_non_ready, record_blob_thumbnail_outcome,
};
use tearleads_engine::blobs::BlobStorePort;

use crate::host_bridge::{EngineHostCallbacks, HostBlobStore, HostStoragePort};

/// Result of a thumbnail delete/clear mutation alongside whether any
/// `blob_thumbnails` row was mutated (removed or marked non-ready) so
/// callers can still invalidate slices after a partial failure.
pub(crate) struct ThumbnailMutationOutcome<T> {
    pub(crate) changed: bool,
    pub(crate) result: Result<T, (&'static str, String)>,
}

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

fn remove_one_thumbnail<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    blobs: &mut HostBlobStore<'_, H>,
    storage_key: &str,
) -> ThumbnailMutationOutcome<bool> {
    // Mark non-ready before deleting files so a crash or delete failure
    // neither leaves a ready row pointing at missing files nor drops the
    // row that tracks remaining files.
    let marked = match mark_blob_thumbnail_non_ready(storage, storage_key) {
        Ok(changed) => changed,
        Err(err) => {
            return ThumbnailMutationOutcome {
                changed: false,
                result: Err(crate::cmd_errors::repo_err(err)),
            };
        }
    };
    let mut first_err: Option<(&'static str, String)> = None;
    for thumb_key in blob_thumbnail_storage_keys(storage_key) {
        if let Err(err) = blobs.delete_blob(&thumb_key)
            && first_err.is_none()
        {
            first_err = Some(crate::cmd_errors::blob_err(err));
        }
    }
    if let Some(err) = first_err {
        return ThumbnailMutationOutcome {
            changed: marked,
            result: Err(err),
        };
    }
    match delete_blob_thumbnail(storage, storage_key) {
        Ok(deleted) => ThumbnailMutationOutcome {
            changed: marked || deleted,
            result: Ok(deleted),
        },
        Err(err) => ThumbnailMutationOutcome {
            changed: marked,
            result: Err(crate::cmd_errors::repo_err(err)),
        },
    }
}

pub(crate) fn delete_blob_thumbnail_core<H: EngineHostCallbacks>(
    host: &H,
    storage_key: &str,
) -> ThumbnailMutationOutcome<bool> {
    let mut blobs = HostBlobStore::new(host);
    let mut storage = HostStoragePort::new(host);
    remove_one_thumbnail(&mut storage, &mut blobs, storage_key)
}

pub(crate) fn clear_blob_thumbnails_core<H: EngineHostCallbacks>(
    host: &H,
) -> ThumbnailMutationOutcome<u64> {
    let mut blobs = HostBlobStore::new(host);
    let mut storage = HostStoragePort::new(host);
    let keys = match list_blob_thumbnail_keys(&mut storage) {
        Ok(keys) => keys,
        Err(err) => {
            return ThumbnailMutationOutcome {
                changed: false,
                result: Err(crate::cmd_errors::repo_err(err)),
            };
        }
    };
    let mut cleared = 0_u64;
    let mut any_changed = false;
    let mut first_err: Option<(&'static str, String)> = None;
    for key in &keys {
        let outcome = remove_one_thumbnail(&mut storage, &mut blobs, key);
        any_changed |= outcome.changed;
        match outcome.result {
            Ok(true) => cleared = cleared.saturating_add(1),
            Ok(false) => {}
            Err(err) => {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
    }
    if let Some(err) = first_err {
        return ThumbnailMutationOutcome {
            changed: any_changed,
            result: Err(err),
        };
    }
    ThumbnailMutationOutcome {
        changed: any_changed,
        result: Ok(cleared),
    }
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
#[path = "tests_thumbnails.rs"]
mod tests;
