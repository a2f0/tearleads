//! Batched document and attachment lane runners on [`CliSyncSession`],
//! sharing single-item refusal isolation with [`crate::online_sync_lanes`].

use std::time::Instant;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::{
    get_document_purge_checkpoint, list_access_manifest_checkpoints_of_object,
};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::{DocumentSyncPassOutcome, DocumentSyncPrefetchOptions, SyncError};
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::online_sync::check_deadline;
use crate::online_sync_keys::{CliSyncSession, DOCUMENTS_APP_KIND};
use crate::online_sync_lanes::{
    BatchAttachmentMode, DocumentBatchSyncOptions, map_document_projection_err,
};
use crate::online_sync_refusals::{
    DocumentBatchSyncOutcome, RefusedItemKind, RefusedSyncItem, is_item_verification_refusal,
};
use crate::trace::Tracer;

const DOCUMENT_PROJECTION_BATCH_SIZE: usize = 32;

fn held_citations_has_object(held: &HeldProjectionCitations, object_id: &str) -> bool {
    held.bundles.values().any(|bundle| {
        bundle.pointer("/manifest/objectId").and_then(Value::as_str) == Some(object_id)
    })
}

fn doc_checkpoint_fingerprint<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Option<Vec<(i64, String)>> {
    list_access_manifest_checkpoints_of_object(storage, "document", document_id)
        .ok()
        .map(|cps| {
            cps.into_iter()
                .map(|cp| (cp.epoch, cp.manifest_hash))
                .collect()
        })
}

impl CliSyncSession {
    /// Runs `sync_document_with_prefetch` and, when `isolate_on_refusal` is set
    /// and a prefetched sibling batch fails with an item verification refusal
    /// before the primary projection commits, retries the primary item alone so
    /// a poisoned sibling cannot refuse it.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn sync_doc_with_optional_isolation<S, H, K, C, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
        prefetch: DocumentSyncPrefetchOptions,
        now_iso: &str,
        isolate_on_refusal: bool,
    ) -> Result<DocumentSyncPassOutcome, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let is_meta_batch = !prefetch.extra_prefetch_meta_containers.is_empty();
        let had_extras = is_meta_batch || !prefetch.extra_prefetch_doc_ids.is_empty();
        let pull_only = prefetch.pull_only;
        let had_primary_before = if is_meta_batch {
            self.executor
                .cached_verified_container_projection(local_id)
                .is_some()
        } else if had_extras {
            held_citations_has_object(&self.held_citations, document_id)
        } else {
            false
        };
        let doc_cp_before = (had_extras && !is_meta_batch)
            .then(|| doc_checkpoint_fingerprint(storage, document_id))
            .flatten();
        let target = tearleads_engine::sync::coordinator::DocumentSyncTarget::new(
            app_kind,
            local_id,
            document_id,
            now_iso,
        );
        let res = self.executor.sync_document_with_prefetch(
            &mut tearleads_engine::sync::coordinator::SyncLanePorts::new(
                storage,
                client,
                crypto,
                rng,
                &mut self.held_citations,
            ),
            target,
            prefetch,
        );
        match res {
            Err(err) if isolate_on_refusal && had_extras && is_item_verification_refusal(&err) => {
                // Only skip isolated retry when the primary projection itself
                // already committed (not merely because a peer chain or vouched
                // policy signer committed earlier during batch warmup).
                let primary_projection_committed = if is_meta_batch {
                    !had_primary_before
                        && self
                            .executor
                            .cached_verified_container_projection(local_id)
                            .is_some()
                } else {
                    let gained_bundle = !had_primary_before
                        && held_citations_has_object(&self.held_citations, document_id);
                    let advanced_cp = doc_cp_before.is_some_and(|before| {
                        doc_checkpoint_fingerprint(storage, document_id)
                            .is_some_and(|after| after != before)
                    });
                    gained_bundle || advanced_cp
                };
                if primary_projection_committed {
                    return Err(err);
                }
                self.executor.sync_document_with_prefetch(
                    &mut tearleads_engine::sync::coordinator::SyncLanePorts::new(
                        storage,
                        client,
                        crypto,
                        rng,
                        &mut self.held_citations,
                    ),
                    target,
                    DocumentSyncPrefetchOptions {
                        pull_only,
                        ..DocumentSyncPrefetchOptions::default()
                    },
                )
            }
            other => other,
        }
    }

    /// Syncs a batch of `(local_id, document_id)` documents (with batched
    /// projection prefetching) and optionally hydrates attachment blobs in
    /// hydrate-only mode via [`tearleads_engine::sync::executor::DefaultSyncLaneExecutor`].
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn sync_documents_batch<H, K, C, R>(
        &mut self,
        store: &mut NativeAccountStore,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        targets: &[(String, String)],
        options: DocumentBatchSyncOptions,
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
        let out = self.sync_documents_batch_with_refusals(
            store, client, crypto, rng, targets, options, now_iso, deadline, tracer, false,
        )?;
        Ok((out.synced_docs, out.hydrated_blobs))
    }

    /// Variant of [`Self::sync_documents_batch`] that can skip documents or
    /// attachments failing cryptographic/integrity verification when
    /// `continue_on_refusal` is set, recording every refusal while syncing the rest.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn sync_documents_batch_with_refusals<H, K, C, R>(
        &mut self,
        store: &mut NativeAccountStore,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        targets: &[(String, String)],
        options: DocumentBatchSyncOptions,
        now_iso: &str,
        deadline: Option<Instant>,
        tracer: &Tracer,
        continue_on_refusal: bool,
    ) -> Result<DocumentBatchSyncOutcome, CliError>
    where
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut out = DocumentBatchSyncOutcome::default();
        for chunk in targets.chunks(DOCUMENT_PROJECTION_BATCH_SIZE) {
            for (idx, (local_id, doc_id)) in chunk.iter().enumerate() {
                check_deadline(deadline, "syncing documents")?;
                if get_document_purge_checkpoint(store.db_mut(), doc_id)?.is_some() {
                    continue;
                }
                let extra_ids = self.doc_ids_to_prefetch(chunk, idx, doc_id);
                match self.sync_doc_with_optional_isolation(
                    store.db_mut(),
                    client,
                    crypto,
                    rng,
                    DOCUMENTS_APP_KIND,
                    local_id,
                    doc_id,
                    DocumentSyncPrefetchOptions {
                        extra_prefetch_doc_ids: extra_ids,
                        extra_prefetch_meta_containers: Vec::new(),
                        pull_only: options.pull_only,
                    },
                    now_iso,
                    continue_on_refusal,
                ) {
                    Ok(DocumentSyncPassOutcome::Synced) => {}
                    Ok(
                        DocumentSyncPassOutcome::TerminallyPurged
                        | DocumentSyncPassOutcome::DeletionChecked(_),
                    ) => continue,
                    Err(SyncError::MissingPurgeProof) if options.ignore_missing => continue,
                    Err(SyncError::HttpStatus(http))
                        if options.ignore_missing && (http.status == 404 || http.status == 410) =>
                    {
                        continue;
                    }
                    Err(err) if continue_on_refusal && is_item_verification_refusal(&err) => {
                        out.refused_docs.push((local_id.clone(), doc_id.clone()));
                        out.refused_items.push(RefusedSyncItem {
                            kind: RefusedItemKind::Document,
                            id: doc_id.clone(),
                            reason: err.to_string(),
                        });
                        continue;
                    }
                    Err(err) => return Err(map_document_projection_err(doc_id, err)),
                }
                out.synced_docs += 1;
                match options.attachments {
                    BatchAttachmentMode::None => {}
                    BatchAttachmentMode::DownloadBlobs => {
                        self.hydrate_doc_attachments_for_batch(
                            store,
                            client,
                            crypto,
                            rng,
                            local_id,
                            doc_id,
                            now_iso,
                            tracer,
                            continue_on_refusal,
                            &mut out,
                        )?;
                    }
                    BatchAttachmentMode::MetadataOnly => {
                        self.verify_doc_attachment_metadata_for_batch(
                            store,
                            client,
                            (crypto, rng),
                            (doc_id, now_iso, continue_on_refusal),
                            &mut out,
                        )?;
                    }
                }
            }
        }
        Ok(out)
    }

    fn doc_ids_to_prefetch(
        &self,
        chunk: &[(String, String)],
        idx: usize,
        doc_id: &str,
    ) -> Vec<String> {
        if self.executor.has_prefetched_doc_projection(doc_id) {
            return Vec::new();
        }
        chunk
            .get(idx + 1..)
            .unwrap_or(&[])
            .iter()
            .filter(|(_, other_id)| !self.executor.has_prefetched_doc_projection(other_id))
            .map(|(_, other_id)| other_id.clone())
            .collect()
    }

    #[allow(clippy::too_many_arguments)]
    fn hydrate_doc_attachments_for_batch<H, K, C, R>(
        &mut self,
        store: &mut NativeAccountStore,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        local_id: &str,
        doc_id: &str,
        now_iso: &str,
        tracer: &Tracer,
        continue_on_refusal: bool,
        out: &mut DocumentBatchSyncOutcome,
    ) -> Result<(), CliError>
    where
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let (db, blobs) = store.split_mut();
        let mut ports = tearleads_engine::sync::coordinator::SyncLanePorts::new(
            db,
            client,
            crypto,
            rng,
            &mut self.held_citations,
        );
        match self.executor.hydrate_attachments_with_downloads(
            &mut ports,
            blobs,
            tearleads_engine::sync::coordinator::AttachmentSyncTarget::new(
                local_id, doc_id, now_iso,
            ),
        ) {
            Ok(downloads) => {
                if !downloads.is_empty() {
                    tracer.event(&format!(
                        "hydrated {} attachment(s) for document {}",
                        downloads.len(),
                        out.synced_docs
                    ));
                }
                out.hydrated_blobs += downloads.len();
                Ok(())
            }
            Err(err) if continue_on_refusal && is_item_verification_refusal(&err) => {
                // `AttachmentSyncStepMachine` stops on the first failing attachment for
                // this document; any blobs already written before the failure remain in
                // the local blob store and are still exported into the `.tbu` archive.
                out.refused_items.push(RefusedSyncItem {
                    kind: RefusedItemKind::Attachment,
                    id: doc_id.to_owned(),
                    reason: err.to_string(),
                });
                Ok(())
            }
            Err(err) => Err(err.into()),
        }
    }

    fn verify_doc_attachment_metadata_for_batch<H, K, C, R>(
        &mut self,
        store: &mut NativeAccountStore,
        client: &mut SyncHttpClient<'_, H, K>,
        (crypto, rng): (&C, &mut R),
        (doc_id, now_iso, continue_on_refusal): (&str, &str, bool),
        out: &mut DocumentBatchSyncOutcome,
    ) -> Result<(), CliError>
    where
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        match self.executor.read_document_access(
            store.db_mut(),
            client,
            crypto,
            rng,
            &mut self.held_citations,
            (doc_id, now_iso),
        ) {
            Ok(_) => Ok(()),
            Err(err) if continue_on_refusal && is_item_verification_refusal(&err) => {
                out.refused_items.push(RefusedSyncItem {
                    kind: RefusedItemKind::Attachment,
                    id: doc_id.to_owned(),
                    reason: err.to_string(),
                });
                Ok(())
            }
            Err(err) => Err(err.into()),
        }
    }
}
