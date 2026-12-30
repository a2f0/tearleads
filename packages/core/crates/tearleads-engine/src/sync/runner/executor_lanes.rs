//! The lanes that [`crate::sync::runner::executor::DefaultSyncLaneExecutor`] runs for the
//! coordinator, over a client that blocks.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::blobs::BlobStorePort;

use crate::sync::SyncError;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_attach::execute_attachment_sync;
use crate::sync::runner::executor_doc::execute_document_sync;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::coordinator_types::SyncLaneExecutor;
use crate::sync::transport::false_deletions::{DoubtfulCheckTarget, run_doubtful_check};
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::signed_reads::{SignedReadOutcome, SignedReadStep};

impl<S, H, B, C, K, R> SyncLaneExecutor<S, H, B, C, K, R> for DefaultSyncLaneExecutor
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    fn sync_document(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<(), SyncError> {
        execute_document_sync(
            self,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            app_kind,
            local_id,
            document_id,
            now_iso,
        )
    }

    fn check_doubtful_deletions(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        target: DoubtfulCheckTarget<'_>,
    ) -> Result<(), SyncError> {
        run_doubtful_check(self, storage, client, crypto, rng, held_citations, target)
    }

    fn read_signed_state(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        step: &mut SignedReadStep,
        now_iso: &str,
    ) -> Result<SignedReadOutcome, SyncError> {
        run_step_machine_blocking(
            self,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            now_iso,
            |deps, incoming| step.step(deps, incoming),
        )
    }

    fn invalidate_projection_caches(&mut self) {
        self.clear_prefetched_doc_caches();
    }

    fn sync_attachments(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        blob_store: &mut B,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        local_id: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<(), SyncError> {
        execute_attachment_sync(
            self,
            storage,
            client,
            blob_store,
            crypto,
            rng,
            held_citations,
            local_id,
            document_id,
            now_iso,
        )
    }

    fn mark_attachment_repair(&mut self, document_id: &str) {
        self.mark_repair_check_document(document_id);
    }

    fn take_attachment_repair_retry(&mut self, document_id: &str) -> bool {
        self.take_repair_retry_document(document_id)
    }
}
