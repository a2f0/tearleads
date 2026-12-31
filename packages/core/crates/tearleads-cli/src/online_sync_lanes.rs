//! Batched container metadata, document, and attachment lane runners on
//! [`CliSyncSession`] delegating to [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`].

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::{ContainerRecord, get_container};
use tearleads_engine::editing::CONTAINER_METADATA_APP_KIND;
use tearleads_engine::sync::false_deletions::DeletionCheckOutcome;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::{DocumentSyncPassOutcome, DocumentSyncPrefetchOptions, SyncError};

use crate::error::CliError;
use crate::online_sync::check_deadline;
use crate::online_sync_keys::{CliSyncSession, DOCUMENTS_APP_KIND};
use crate::online_sync_refusals::{
    ContainerBatchSyncOutcome, RefusedItemKind, RefusedSyncItem, cli_err_is_item_refusal,
};

const CONTAINER_PROJECTION_BATCH_SIZE: usize = 24;

/// Borrowed storage, HTTP client, bulk crypto, and RNG ports for [`CliSyncSession`] lanes.
pub(crate) struct CliSyncPorts<
    'a,
    'c,
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
> {
    pub(crate) storage: &'a mut S,
    pub(crate) client: &'a mut SyncHttpClient<'c, H, K>,
    pub(crate) crypto: &'a C,
    pub(crate) rng: &'a mut R,
}

impl<
    'a,
    'c,
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
> CliSyncPorts<'a, 'c, S, H, K, C, R>
{
    pub(crate) fn new(
        storage: &'a mut S,
        client: &'a mut SyncHttpClient<'c, H, K>,
        crypto: &'a C,
        rng: &'a mut R,
    ) -> Self {
        Self {
            storage,
            client,
            crypto,
            rng,
        }
    }
}

/// Attachment handling depth for [`CliSyncSession::sync_documents_batch`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum BatchAttachmentMode {
    /// Do not fetch attachment listings or blob payloads.
    #[default]
    None,
    /// Verify and persist remote attachment binding metadata without downloading blob bytes.
    MetadataOnly,
    /// Download and hydrate referenced attachment blobs in hydrate-only mode.
    DownloadBlobs,
}

/// Options controlling a [`CliSyncSession::sync_documents_batch`] run.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct DocumentBatchSyncOptions {
    /// Attachment metadata/blob verification depth.
    pub(crate) attachments: BatchAttachmentMode,
    /// Skip documents that return `404`/`410` or lack a purge proof.
    pub(crate) ignore_missing: bool,
    /// Perform read-only pulls without pushing queued local edits or rekeying.
    pub(crate) pull_only: bool,
}

fn map_container_projection_err(container_id: &str, err: SyncError) -> CliError {
    match err {
        SyncError::HttpStatus(http) => CliError::Runtime(format!(
            "failed to load container projection for {container_id} (HTTP {}): {}",
            http.status, http.message
        )),
        other => CliError::Sync(other),
    }
}

pub(crate) fn map_document_projection_err(document_id: &str, err: SyncError) -> CliError {
    match err {
        SyncError::HttpStatus(http) => CliError::Runtime(format!(
            "failed to load document projection for {document_id} (HTTP {}): {}",
            http.status, http.message
        )),
        other => CliError::Sync(other),
    }
}

impl CliSyncSession {
    /// Verifies container projections, unwraps container KEKs, and pulls
    /// container metadata documents (`display_name`, `icon`) via the shared
    /// [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`] step machine.
    pub(crate) fn sync_containers_and_metadata<S, H, K, C, R>(
        &mut self,
        ports: &mut CliSyncPorts<'_, '_, S, H, K, C, R>,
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
        let out = self.sync_containers_and_metadata_with_refusals(
            ports, containers, now_iso, deadline, false,
        )?;
        Ok((out.projections, out.metadata_ready))
    }

    /// Variant of [`Self::sync_containers_and_metadata`] that can skip folders
    /// failing cryptographic/integrity verification when `continue_on_refusal`
    /// is set, recording each refusal while continuing to verify the rest.
    pub(crate) fn sync_containers_and_metadata_with_refusals<S, H, K, C, R>(
        &mut self,
        ports: &mut CliSyncPorts<'_, '_, S, H, K, C, R>,
        containers: &[ContainerRecord],
        now_iso: &str,
        deadline: Option<Instant>,
        continue_on_refusal: bool,
    ) -> Result<ContainerBatchSyncOutcome, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut out = ContainerBatchSyncOutcome::default();
        for chunk in containers.chunks(CONTAINER_PROJECTION_BATCH_SIZE) {
            for (idx, ctr) in chunk.iter().enumerate() {
                check_deadline(deadline, "syncing container metadata")?;
                match self.sync_one_container_in_chunk(
                    ports,
                    chunk,
                    idx,
                    ctr,
                    now_iso,
                    continue_on_refusal,
                ) {
                    Ok((proj, ready)) => {
                        let _ = out.projections.insert(ctr.id.clone(), proj);
                        if ready {
                            let _ = out.metadata_ready.insert(ctr.id.clone());
                        }
                    }
                    Err(err) if continue_on_refusal && cli_err_is_item_refusal(&err) => {
                        out.refused_containers.push(ctr.clone());
                        out.refused_items.push(RefusedSyncItem {
                            kind: RefusedItemKind::Folder,
                            id: ctr.id.clone(),
                            reason: err.to_string(),
                        });
                    }
                    Err(err) => return Err(err),
                }
            }
        }
        Ok(out)
    }

    fn sync_one_container_in_chunk<S, H, K, C, R>(
        &mut self,
        ports: &mut CliSyncPorts<'_, '_, S, H, K, C, R>,
        chunk: &[ContainerRecord],
        idx: usize,
        ctr: &ContainerRecord,
        now_iso: &str,
        continue_on_refusal: bool,
    ) -> Result<(Value, bool), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let Some(mut meta_doc_id) = ctr.metadata_document_id.clone().filter(|s| !s.is_empty())
        else {
            let proj = self.verify_container_fallback(
                ports.storage,
                ports.client,
                ports.crypto,
                &ctr.id,
                now_iso,
            )?;
            return Ok((proj, false));
        };
        let mut is_name_read = false;
        // Up to three passes: one to reverse a false deletion record, plus at most
        // two if the signed head names another metadata document than the listing did.
        for _ in 0..3 {
            let extra_pairs = self.names_to_prefetch(chunk, idx, &meta_doc_id);
            let target = tearleads_engine::sync::coordinator::DocumentSyncTarget::new(
                CONTAINER_METADATA_APP_KIND,
                &ctr.id,
                &meta_doc_id,
                now_iso,
            );
            match self.sync_doc_with_optional_isolation(
                ports,
                target,
                DocumentSyncPrefetchOptions {
                    extra_prefetch_doc_ids: Vec::new(),
                    extra_prefetch_meta_containers: extra_pairs,
                    pull_only: true,
                },
                continue_on_refusal,
            ) {
                Ok(DocumentSyncPassOutcome::Synced) => {}
                Ok(DocumentSyncPassOutcome::DeletionChecked(DeletionCheckOutcome::Reversed)) => {
                    continue;
                }
                Ok(
                    DocumentSyncPassOutcome::TerminallyPurged
                    | DocumentSyncPassOutcome::DeletionChecked(
                        DeletionCheckOutcome::Kept | DeletionCheckOutcome::Unsettled,
                    ),
                ) => break,
                Err(SyncError::MetadataDocumentMissing { .. }) => {
                    let proj = self.verify_container_fallback(
                        ports.storage,
                        ports.client,
                        ports.crypto,
                        &ctr.id,
                        now_iso,
                    )?;
                    return Ok((proj, false));
                }
                Err(err) => return Err(map_container_projection_err(&ctr.id, err)),
            }
            let held = get_container(ports.storage, &ctr.id).map_err(SyncError::from)?;
            let signed_id = held
                .and_then(|c| c.metadata_document_id)
                .unwrap_or_default();
            is_name_read = signed_id == meta_doc_id;
            if is_name_read || signed_id.is_empty() {
                break;
            }
            meta_doc_id = signed_id;
        }
        let cached = self
            .executor
            .cached_container_projection(ports.storage, &ctr.id)?;
        let proj = match cached.cloned() {
            Some(cached) => cached,
            None => self.verify_container_fallback(
                ports.storage,
                ports.client,
                ports.crypto,
                &ctr.id,
                now_iso,
            )?,
        };
        Ok((proj, is_name_read))
    }

    /// The name documents of the folders after `idx`, to be asked for together with
    /// `meta_doc_id`, unless that one is here already.
    fn names_to_prefetch(
        &self,
        chunk: &[ContainerRecord],
        idx: usize,
        meta_doc_id: &str,
    ) -> Vec<(String, String)> {
        if self.executor.has_prefetched_doc_projection(meta_doc_id) {
            return Vec::new();
        }
        let later = chunk.get(idx + 1..).unwrap_or(&[]).iter();
        later
            .filter_map(|other| {
                let mid = other
                    .metadata_document_id
                    .as_deref()
                    .filter(|s| !s.is_empty())?;
                (!self.executor.has_prefetched_doc_projection(mid))
                    .then(|| (other.id.clone(), mid.to_owned()))
            })
            .collect()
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
                tearleads_engine::sync::ContainerUnwrapRequest::new(container_id, now_iso),
            )
            .map(|v| v.projection)
            .map_err(|e| map_container_projection_err(container_id, e))
    }

    /// Recovers historical KEK epochs (via inline keyring / `/kek-log`) for
    /// `container_id` once per session whenever its verified projection is past
    /// `containerKeyEpoch == 1`.
    pub(crate) fn ensure_container_kek_history<S, H, K, C>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        container_id: &str,
        projection: &Value,
        now_iso: &str,
    ) -> Result<(), CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    {
        let leaf_epoch = projection
            .get("containerKeks")
            .and_then(Value::as_array)
            .and_then(|k| k.last())
            .and_then(|level| level.get("containerKeyEpoch"))
            .and_then(Value::as_u64)
            .unwrap_or(1);
        if leaf_epoch <= 1 || self.recovered_kek_history_containers.contains(container_id) {
            return Ok(());
        }
        let _ = self
            .executor
            .verify_and_unwrap_container(
                storage,
                client,
                crypto,
                &mut self.held_citations,
                tearleads_engine::sync::ContainerUnwrapRequest::with_history(container_id, now_iso),
            )
            .map_err(|e| map_container_projection_err(container_id, e))?;
        let _ = self
            .recovered_kek_history_containers
            .insert(container_id.to_owned());
        Ok(())
    }

    /// Pulls one document in read-only mode (no push of queued local edits).
    pub(crate) fn pull_single_document<S, H, K, C, R>(
        &mut self,
        ports: &mut CliSyncPorts<'_, '_, S, H, K, C, R>,
        local_id: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<DocumentSyncPassOutcome, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        if get_document_purge_checkpoint(ports.storage, document_id)?.is_some() {
            return Ok(DocumentSyncPassOutcome::TerminallyPurged);
        }
        self.executor
            .sync_document_with_prefetch(
                &mut tearleads_engine::sync::coordinator::SyncLanePorts::new(
                    ports.storage,
                    ports.client,
                    ports.crypto,
                    ports.rng,
                    &mut self.held_citations,
                ),
                tearleads_engine::sync::coordinator::DocumentSyncTarget::new(
                    DOCUMENTS_APP_KIND,
                    local_id,
                    document_id,
                    now_iso,
                ),
                DocumentSyncPrefetchOptions {
                    pull_only: true,
                    ..DocumentSyncPrefetchOptions::default()
                },
            )
            .map_err(|err| map_document_projection_err(document_id, err))
    }

    /// Syncs one document (pushing queued local edits and pulling remote updates)
    /// via [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`].
    pub(crate) fn sync_single_document<S, H, K, C, R>(
        &mut self,
        ports: &mut CliSyncPorts<'_, '_, S, H, K, C, R>,
        local_id: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<DocumentSyncPassOutcome, CliError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.executor
            .sync_document_with_prefetch(
                &mut tearleads_engine::sync::coordinator::SyncLanePorts::new(
                    ports.storage,
                    ports.client,
                    ports.crypto,
                    ports.rng,
                    &mut self.held_citations,
                ),
                tearleads_engine::sync::coordinator::DocumentSyncTarget::new(
                    DOCUMENTS_APP_KIND,
                    local_id,
                    document_id,
                    now_iso,
                ),
                DocumentSyncPrefetchOptions::default(),
            )
            .map_err(|err| map_document_projection_err(document_id, err))
    }
}
