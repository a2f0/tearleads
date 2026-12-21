//! Loads the document and the folder of a link or unlink.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::SyncError;
use super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::step_recipient_refresh::MutationPorts;
use super::step_repair::RepairDocumentAncestorsStep;

pub(super) fn load_target_container_projection<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    target_container_id: &str,
    use_cache: bool,
    now_iso: &str,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    if use_cache
        && let Some(cached) = ports
            .exec
            .cached_container_projection(ports.storage, target_container_id)?
    {
        return Ok(cached.clone());
    }
    fetch_and_verify_container_projection(
        ports.exec,
        ports.storage,
        ports.client,
        ports.held,
        target_container_id,
        now_iso,
    )
}

/// The document with the keys of its folders current, rekeying them if needed,
/// together with whether it came from the in-memory verified projection cache.
pub(super) fn load_current_document<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    document_id: &str,
    use_cached: bool,
    now_iso: &str,
) -> Result<(Value, bool), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let cached = if use_cached {
        ports
            .exec
            .cached_document_projection(ports.storage, document_id)?
    } else {
        None
    };
    let from_cache = cached.is_some();
    let document = match cached {
        Some(cached) => cached,
        None => fetch_and_verify_document_projection(
            ports.exec,
            ports.storage,
            ports.client,
            ports.held,
            document_id,
            now_iso,
        )?,
    };
    let step = RepairDocumentAncestorsStep::new(document_id.to_owned(), document);
    let doc_proj = ports.run_repair(step, now_iso)?;
    ports
        .exec
        .insert_verified_doc_projection(document_id.to_owned(), doc_proj.clone());
    Ok((doc_proj, from_cache))
}
