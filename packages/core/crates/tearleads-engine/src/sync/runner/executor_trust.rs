//! Cryptographic trust helpers for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`]:
//! verified projection fetching (driving [`crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep`]
//! with on-demand peer chain warming and staged group policy warming) and
//! post-verification held-citation caching.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, PortError, RngPort, StoragePort};
use tearleads_core::canonical::StringSet;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::held_placements as held;
use crate::sync::proj::projections_citations::{
    DecodedContainerProjectionItem, DecodedDocumentProjectionItem, HeldProjectionCitations,
    MAX_WRITER_PROJECTION_BATCH_ITEMS, UsedHeldCitations, to_served_access_manifest_bundle,
};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::policy::step_projection_checkpoints::{
    container_projection_is_current, document_projection_is_current,
};
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::{ServedProjectionRef as ServedRef, SyncError};

pub(in crate::sync) struct NoopRng;

impl RngPort for NoopRng {
    fn fill_bytes(&mut self, _dest: &mut [u8]) -> Result<(), PortError> {
        Err(PortError::Unavailable(
            "RNG not used during verified projection fetch".to_owned(),
        ))
    }
}

/// Fetches, warms any unknown peer chains and referenced `group` principal
/// policies (plus caller group ML-KEM unwrap keys), and cryptographically
/// verifies a single `ContainerWriterProjection`, retrying once after evicting
/// held citations.
pub(in crate::sync) fn fetch_and_verify_container_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    now_iso: &str,
) -> Result<Value, SyncError> {
    read_container_projection(exec, storage, client, held, container_id, now_iso, &mut 0)
}

/// Like [`fetch_and_verify_container_projection`], but `None` when the server
/// does not hand out this container. A refused read of what the check needs
/// besides, such as a group's policy, stays an error: it says nothing about the
/// container.
pub(in crate::sync) fn fetch_and_verify_available_container_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    now_iso: &str,
) -> Result<Option<Value>, SyncError> {
    let mut answer_status = 0;
    let read = read_container_projection(
        exec,
        storage,
        client,
        held,
        container_id,
        now_iso,
        &mut answer_status,
    );
    match read {
        // The query itself was answered, so this is what it says of the container.
        Err(SyncError::HttpStatus(http))
            if matches!(http.status, 403 | 404) && answer_status == 200 =>
        {
            Ok(None)
        }
        read => read.map(Some),
    }
}

/// Runs `step` to completion and sets `answer_status` to the HTTP status of the
/// last answer when provided.
#[allow(clippy::too_many_arguments)]
fn run_projection_step<S: StoragePort + ?Sized, H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    step: &mut FetchVerifiedProjectionStep,
    warmed_users: &mut StringSet,
    now_iso: &str,
    mut answer_status: Option<&mut u16>,
) -> Result<Value, SyncError> {
    let mut rng = NoopRng;
    run_step_machine_blocking(
        exec,
        storage,
        client,
        &PureRustBulkCrypto,
        &mut rng,
        held,
        now_iso,
        |deps, incoming| {
            if let (Some(slot), Some(Ok(answer))) = (answer_status.as_deref_mut(), &incoming) {
                *slot = answer.status;
            }
            step.step(deps, incoming, warmed_users)
        },
    )
}

/// Sets `answer_status` to the HTTP status of the last answer.
fn read_container_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_id: &str,
    now_iso: &str,
    answer_status: &mut u16,
) -> Result<Value, SyncError> {
    let mut step = FetchVerifiedProjectionStep::container(container_id);
    let mut warmed_users = StringSet::new();
    run_projection_step(
        exec,
        storage,
        client,
        held,
        &mut step,
        &mut warmed_users,
        now_iso,
        Some(answer_status),
    )
}

/// Fetches, warms any unknown peer chains and referenced `group` principal
/// policies (plus caller group ML-KEM unwrap keys), and cryptographically
/// verifies a batch of `ContainerWriterProjection`s, chunked by
/// [`MAX_WRITER_PROJECTION_BATCH_ITEMS`], and caches them.
pub(in crate::sync) fn fetch_and_verify_container_projections_batch<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    container_ids: &[String],
    now_iso: &str,
) -> Result<(), SyncError> {
    let mut seen = StringSet::new();
    let unique_ids: Vec<String> = container_ids
        .iter()
        .filter(|id| seen.insert((*id).clone()))
        .cloned()
        .collect();
    let mut warmed_users = StringSet::new();
    for chunk in unique_ids.chunks(MAX_WRITER_PROJECTION_BATCH_ITEMS) {
        let Some((primary_id, extra_ids)) = chunk.split_first() else {
            continue;
        };
        let mut step = if extra_ids.is_empty() {
            FetchVerifiedProjectionStep::container(primary_id)
        } else {
            FetchVerifiedProjectionStep::container_batch(primary_id, extra_ids.to_vec())
        };
        let primary = run_projection_step(
            exec,
            storage,
            client,
            held,
            &mut step,
            &mut warmed_users,
            now_iso,
            None,
        )?;
        exec.prime_verified_container_projection(primary_id.clone(), primary);
        for eid in extra_ids {
            if !step.verified_extra_ids.contains(eid) {
                let extra = fetch_and_verify_container_projection(
                    exec, storage, client, held, eid, now_iso,
                )?;
                exec.prime_verified_container_projection(eid.clone(), extra);
            }
        }
    }
    Ok(())
}

/// Fetches, warms any unknown peer chains and referenced `group` principal
/// policies, and cryptographically verifies two `ContainerWriterProjection`s
/// in one batched `POST /containers/writer-projections/query` round trip.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn fetch_and_verify_container_projections_pair<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    primary_id: &str,
    secondary_id: &str,
    now_iso: &str,
) -> Result<(Value, Value), SyncError> {
    if primary_id == secondary_id {
        let one = fetch_and_verify_container_projection(
            exec, storage, client, held, primary_id, now_iso,
        )?;
        return Ok((one.clone(), one));
    }
    let mut step =
        FetchVerifiedProjectionStep::container_batch(primary_id, vec![secondary_id.to_owned()]);
    let mut warmed_users = StringSet::new();
    let primary = run_projection_step(
        exec,
        storage,
        client,
        held,
        &mut step,
        &mut warmed_users,
        now_iso,
        None,
    )?;
    let cached = if step.verified_extra_ids.contains(secondary_id) {
        exec.cached_container_projection(storage, secondary_id)?
    } else {
        None
    };
    let secondary = match cached {
        Some(cached) => cached.clone(),
        None => fetch_and_verify_container_projection(
            exec,
            storage,
            client,
            held,
            secondary_id,
            now_iso,
        )?,
    };
    Ok((primary, secondary))
}

/// Fetches, warms any unknown peer chains and referenced `group` principal
/// policies (plus caller group ML-KEM unwrap keys), and cryptographically
/// verifies a single `DocumentWriterProjection`, retrying once after evicting
/// held citations.
pub(in crate::sync) fn fetch_and_verify_document_projection<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    held: &mut HeldProjectionCitations,
    document_id: &str,
    now_iso: &str,
) -> Result<Value, SyncError> {
    let mut step = FetchVerifiedProjectionStep::document(document_id);
    let mut warmed_users = StringSet::new();
    run_projection_step(
        exec,
        storage,
        client,
        held,
        &mut step,
        &mut warmed_users,
        now_iso,
        None,
    )
}

pub(in crate::sync) fn used_citations_non_empty(used: &UsedHeldCitations) -> bool {
    !used.bundle_hashes.is_empty()
        || !used.kek_level_digests.is_empty()
        || !used.directory_state_hashes.is_empty()
}

pub(in crate::sync) fn extract_container_projection_item(
    results: Vec<DecodedContainerProjectionItem>,
    container_id: &str,
) -> Result<Value, SyncError> {
    for item in results {
        match item {
            DecodedContainerProjectionItem::Projection {
                container_id: cid,
                projection,
                ..
            } if cid == container_id => return Ok(projection),
            DecodedContainerProjectionItem::Failure {
                container_id: cid,
                failure,
                ..
            } if cid == container_id => {
                return Err(failure.into());
            }
            _ => {}
        }
    }
    Err(SyncError::Protocol(format!(
        "container projection query omitted {container_id}"
    )))
}

pub(in crate::sync) fn extract_document_projection_item(
    results: Vec<DecodedDocumentProjectionItem>,
    document_id: &str,
) -> Result<Value, SyncError> {
    for item in results {
        match item {
            DecodedDocumentProjectionItem::Projection {
                document_id: did,
                projection,
            } if did == document_id => return Ok(projection),
            DecodedDocumentProjectionItem::Failure {
                document_id: did,
                failure,
            } if did == document_id => {
                return Err(failure.into());
            }
            _ => {}
        }
    }
    Err(SyncError::Protocol(format!(
        "document projection query omitted {document_id}"
    )))
}

fn cache_policy_evidence_directories(held: &mut HeldProjectionCitations, projection: &Value) {
    let Some(payloads) = projection
        .get("policyEvidence")
        .and_then(|pe| pe.get("organizationPayloads"))
        .and_then(Value::as_array)
    else {
        return;
    };
    for entry in payloads {
        if let (Some(sh), Some(payload)) = (
            entry
                .get("reference")
                .and_then(|r| r.get("stateHash"))
                .and_then(Value::as_str),
            entry.get("payload").filter(|v| !v.is_null()),
        ) {
            held.insert_directory_payload(sh.to_owned(), payload.clone());
        }
    }
}

impl DefaultSyncLaneExecutor {
    /// The cached projection of a container, unless this device has verified a
    /// newer state since: its keys may belong to someone who has left.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the checkpoints cannot be read.
    pub fn cached_container_projection<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        container_id: &str,
    ) -> Result<Option<&Value>, SyncError> {
        let Some(cached) = self.verified_container_projections.get(container_id) else {
            return Ok(None);
        };
        let is_current = container_projection_is_current(storage, ServedRef::from_wire(cached))?;
        Ok(is_current.then_some(cached))
    }

    /// The cached projection of a document, unless this device has verified a
    /// newer state since of the document or of a container it is in.
    ///
    /// That a listing has named a newer one does not count here. A move is run again
    /// from its start after each answer, and must then go by the same projection.
    pub(in crate::sync) fn cached_document_projection<S: StoragePort + ?Sized>(
        &self,
        storage: &mut S,
        document_id: &str,
    ) -> Result<Option<Value>, SyncError> {
        let Some(cached) = self.verified_doc_projections.get(document_id) else {
            return Ok(None);
        };
        let is_current = document_projection_is_current(storage, ServedRef::from_wire(cached))?;
        Ok(is_current.then(|| cached.clone()))
    }

    /// Takes the projection prefetched for a document's next sync, on the same
    /// condition as [`cached_head_for_sync`], and unless a listing has hidden the
    /// document since. An edit does not ask for that: it would each time.
    ///
    /// [`cached_head_for_sync`]: crate::sync::placements::held_placements::cached_head_for_sync
    pub(in crate::sync) fn take_prefetched_doc_projection<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        document_id: &str,
    ) -> Result<Option<Value>, SyncError> {
        let Some(prefetched) = self.prefetched_doc_projections.remove(document_id) else {
            return Ok(None);
        };
        let head = held::VerifiedDocumentHeadRef::from_verified(&prefetched);
        let is_usable = !held::is_hidden_since(storage, document_id, head)?
            && held::is_held_head_current(storage, &self.default_app_kind, document_id, head)?;
        Ok(is_usable.then_some(prefetched))
    }
}

/// Caches verified manifest bundles and KEK levels from a verified
/// `ContainerWriterProjection` into `held`.
pub(crate) fn cache_verified_container_projection(
    held: &mut HeldProjectionCitations,
    projection: &Value,
) {
    cache_policy_evidence_directories(held, projection);
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        for bundle in path {
            if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                held.insert_served_bundle(served);
            }
        }
    }
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for level in keks {
            if let Some(hist) = level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                for bundle in hist {
                    if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                        held.insert_served_bundle(served);
                    }
                }
            }
            let _ = held.insert_kek_level(level.clone());
        }
    }
}

/// Caches verified manifest bundles and KEK levels from a verified
/// `DocumentWriterProjection` into `held`.
pub(crate) fn cache_verified_document_projection(
    held: &mut HeldProjectionCitations,
    doc_projection: &Value,
) {
    cache_policy_evidence_directories(held, doc_projection);
    if let Some(m) = doc_projection.get("documentManifest")
        && let Ok(served) = to_served_access_manifest_bundle(m)
    {
        held.insert_served_bundle(served);
    }
    for field in [
        "documentManifestHistory",
        "documentContainerManifestHistory",
    ] {
        if let Some(arr) = doc_projection.get(field).and_then(Value::as_array) {
            for bundle in arr {
                if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                    held.insert_served_bundle(served);
                }
            }
        }
    }
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for p in paths {
            cache_verified_container_projection(held, p);
        }
    }
    if let Some(public_paths) = doc_projection
        .get("linkedContainerPublicPaths")
        .and_then(Value::as_array)
    {
        for p in public_paths {
            if let Some(arr) = p.get("path").and_then(Value::as_array) {
                for bundle in arr {
                    if let Ok(served) = to_served_access_manifest_bundle(bundle) {
                        held.insert_served_bundle(served);
                    }
                }
            }
        }
    }
}
