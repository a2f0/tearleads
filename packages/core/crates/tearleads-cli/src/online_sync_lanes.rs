//! Batched container metadata, document, and attachment lane runners on
//! [`CliSyncSession`] delegating to [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`].

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::online_sync::check_deadline;
use crate::online_sync_keys::{CliSyncSession, DOCUMENTS_APP_KIND};
use crate::trace::Tracer;

const CONTAINER_PROJECTION_BATCH_SIZE: usize = 24;
const DOCUMENT_PROJECTION_BATCH_SIZE: usize = 32;

fn map_container_projection_err(container_id: &str, err: SyncError) -> CliError {
    match err {
        SyncError::HttpStatus {
            status, message, ..
        } => CliError::Runtime(format!(
            "failed to load container projection for {container_id} (HTTP {status}): {message}"
        )),
        other => CliError::Sync(other),
    }
}

fn map_document_projection_err(document_id: &str, err: SyncError) -> CliError {
    match err {
        SyncError::HttpStatus {
            status, message, ..
        } => CliError::Runtime(format!(
            "failed to load document projection for {document_id} (HTTP {status}): {message}"
        )),
        other => CliError::Sync(other),
    }
}

impl CliSyncSession {
    /// Verifies container projections, unwraps container KEKs, and pulls
    /// container metadata documents (`display_name`, `icon`) via the shared
    /// [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`] step machine.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn sync_containers_and_metadata<S, H, K, C, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        containers: &[ContainerRecord],
        now_iso: &str,
        deadline: Option<Instant>,
    ) -> Result<(BTreeMap<String, Value>, BTreeSet<String>), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut projections = BTreeMap::new();
        let mut metadata_ready = BTreeSet::new();
        for chunk in containers.chunks(CONTAINER_PROJECTION_BATCH_SIZE) {
            for (idx, ctr) in chunk.iter().enumerate() {
                check_deadline(deadline, "syncing container metadata")?;
                let (proj, ready) = self.sync_one_container_in_chunk(
                    storage, client, crypto, rng, chunk, idx, ctr, now_iso,
                )?;
                let _ = projections.insert(ctr.id.clone(), proj);
                if ready {
                    let _ = metadata_ready.insert(ctr.id.clone());
                }
            }
        }
        Ok((projections, metadata_ready))
    }

    #[allow(clippy::too_many_arguments)]
    fn sync_one_container_in_chunk<S, H, K, C, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        chunk: &[ContainerRecord],
        idx: usize,
        ctr: &ContainerRecord,
        now_iso: &str,
    ) -> Result<(Value, bool), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let Some(meta_doc_id) = ctr
            .metadata_document_id
            .as_deref()
            .filter(|s| !s.is_empty())
        else {
            let proj = self.verify_container_fallback(storage, client, crypto, &ctr.id, now_iso)?;
            return Ok((proj, false));
        };
        let extra_pairs: Vec<(String, String)> =
            if self.executor.has_prefetched_doc_projection(meta_doc_id) {
                Vec::new()
            } else {
                chunk
                    .get(idx + 1..)
                    .unwrap_or(&[])
                    .iter()
                    .filter_map(|other| {
                        let mid = other
                            .metadata_document_id
                            .as_deref()
                            .filter(|s| !s.is_empty())?;
                        (!self.executor.has_prefetched_doc_projection(mid))
                            .then(|| (other.id.clone(), mid.to_owned()))
                    })
                    .collect()
            };
        match self.executor.sync_document_with_prefetch(
            storage,
            client,
            crypto,
            rng,
            &mut self.held_citations,
            CONTAINER_METADATA_APP_KIND,
            &ctr.id,
            meta_doc_id,
            Vec::new(),
            extra_pairs,
            now_iso,
        ) {
            Ok(()) => {
                let proj = match self
                    .executor
                    .cached_verified_container_projection(&ctr.id)
                    .cloned()
                {
                    Some(cached) => cached,
                    None => {
                        self.verify_container_fallback(storage, client, crypto, &ctr.id, now_iso)?
                    }
                };
                Ok((proj, true))
            }
            Err(SyncError::Protocol(ref msg)) if msg.contains("metadataDocument missing") => {
                let proj =
                    self.verify_container_fallback(storage, client, crypto, &ctr.id, now_iso)?;
                Ok((proj, false))
            }
            Err(err) => Err(map_container_projection_err(&ctr.id, err)),
        }
    }

    fn verify_container_fallback<S, H, K, C>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        container_id: &str,
        now_iso: &str,
    ) -> Result<Value, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    {
        self.executor
            .verify_and_unwrap_container(
                storage,
                client,
                crypto,
                &mut self.held_citations,
                container_id,
                false,
                now_iso,
            )
            .map(|v| v.projection)
            .map_err(|e| map_container_projection_err(container_id, e))
    }

    /// Syncs one document via [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`].
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn sync_single_document<S, H, K, C, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        local_id: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.executor
            .sync_document_with_prefetch(
                storage,
                client,
                crypto,
                rng,
                &mut self.held_citations,
                DOCUMENTS_APP_KIND,
                local_id,
                document_id,
                Vec::new(),
                Vec::new(),
                now_iso,
            )
            .map_err(|err| map_document_projection_err(document_id, err))
    }

    /// Syncs a batch of `(local_id, document_id)` documents (with batched
    /// projection prefetching) and optionally hydrates attachment blobs via
    /// [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`].
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn sync_documents_batch<H, K, C, R>(
        &mut self,
        store: &mut NativeAccountStore,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        targets: &[(String, String)],
        include_blobs: bool,
        ignore_missing: bool,
        now_iso: &str,
        deadline: Option<Instant>,
        tracer: &Tracer,
    ) -> Result<(usize, usize), CliError>
    where
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut synced_docs = 0_usize;
        let mut hydrated_blobs = 0_usize;
        for chunk in targets.chunks(DOCUMENT_PROJECTION_BATCH_SIZE) {
            for (idx, (local_id, doc_id)) in chunk.iter().enumerate() {
                check_deadline(deadline, "syncing documents")?;
                let extra_ids: Vec<String> = if self.executor.has_prefetched_doc_projection(doc_id)
                {
                    Vec::new()
                } else {
                    chunk
                        .get(idx + 1..)
                        .unwrap_or(&[])
                        .iter()
                        .filter(|(_, other_id)| {
                            !self.executor.has_prefetched_doc_projection(other_id)
                        })
                        .map(|(_, other_id)| other_id.clone())
                        .collect()
                };
                match self.executor.sync_document_with_prefetch(
                    store.db_mut(),
                    client,
                    crypto,
                    rng,
                    &mut self.held_citations,
                    DOCUMENTS_APP_KIND,
                    local_id,
                    doc_id,
                    extra_ids,
                    Vec::new(),
                    now_iso,
                ) {
                    Ok(()) => {}
                    Err(SyncError::HttpStatus { status, .. })
                        if ignore_missing && (status == 404 || status == 410) =>
                    {
                        continue;
                    }
                    Err(err) => return Err(map_document_projection_err(doc_id, err)),
                }
                synced_docs += 1;
                if include_blobs {
                    let (db, blobs) = store.split_mut();
                    let downloads = self.executor.sync_attachments_with_downloads(
                        db,
                        client,
                        blobs,
                        crypto,
                        rng,
                        &mut self.held_citations,
                        local_id,
                        doc_id,
                        now_iso,
                    )?;
                    if !downloads.is_empty() {
                        tracer.event(&format!(
                            "hydrated {} attachment(s) for document {synced_docs}",
                            downloads.len()
                        ));
                    }
                    hydrated_blobs += downloads.len();
                }
            }
        }
        Ok((synced_docs, hydrated_blobs))
    }
}
