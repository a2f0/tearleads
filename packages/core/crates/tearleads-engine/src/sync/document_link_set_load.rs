//! Loads the document and the folder of a link or unlink.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::SyncError;
use super::document_stale_heal_seal::repair_and_refresh_document_projection;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_trust::{
    fetch_and_verify_container_projection, fetch_and_verify_document_projection,
};
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::step_recipient_refresh::MutationPorts;

pub(super) fn load_target_container_projection<S, H, K>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    target_container_id: &str,
    use_cache: bool,
    now_iso: &str,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    if use_cache
        && let Some(cached) = exec.cached_container_projection(storage, target_container_id)?
    {
        return Ok(cached.clone());
    }
    fetch_and_verify_container_projection(exec, storage, client, held, target_container_id, now_iso)
}

/// The document with the keys of its folders current, rekeying them if needed.
#[allow(clippy::too_many_arguments)]
pub(super) fn load_current_document<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    document_id: &str,
    use_cached: bool,
    now_iso: &str,
) -> Result<Value, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let (doc_proj_raw, fetched_fresh) = if use_cached
        && let Some(cached) = exec.cached_document_projection(storage, document_id)?
    {
        (cached, false)
    } else {
        (
            fetch_and_verify_document_projection(
                exec,
                storage,
                client,
                held,
                document_id,
                now_iso,
            )?,
            true,
        )
    };
    let mut repaired = Vec::new();
    let doc_org_id = doc_proj_raw
        .get("organizationId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let author = exec.author_for_organization(&doc_org_id);
    let mut ports = MutationPorts {
        exec: &mut *exec,
        storage: &mut *storage,
        client: &mut *client,
        crypto,
        rng: &mut *rng,
        held: &mut *held,
    };
    let doc_proj = ports.retry_with_current(now_iso, |ports| {
        let (ctx, known_keks) = ports
            .exec
            .split_mutation_context_with_author_mut(&author, now_iso);
        repair_and_refresh_document_projection(
            ports.storage,
            ports.client,
            ports.crypto,
            ports.rng,
            ports.held,
            document_id,
            doc_proj_raw.clone(),
            &ctx,
            known_keks,
            &mut repaired,
        )
    })?;
    if fetched_fresh || !repaired.is_empty() {
        exec.insert_verified_doc_projection(document_id.to_owned(), doc_proj.clone());
    }
    Ok(doc_proj)
}
