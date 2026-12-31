//! The lanes that [`crate::sync::runner::executor::DefaultSyncLaneExecutor`] runs for the
//! coordinator, over a client that blocks.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::blobs::BlobStorePort;

use crate::sync::SyncError;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_attach::execute_attachment_sync;
use crate::sync::runner::executor_doc::execute_document_sync;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::coordinator_types::{
    AttachmentSyncTarget, DocumentSyncTarget, SyncLaneExecutor, SyncLanePorts,
};
use crate::sync::transport::false_deletions::{DoubtfulCheckTarget, run_doubtful_check};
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
        ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        target: DocumentSyncTarget<'_>,
    ) -> Result<(), SyncError> {
        execute_document_sync(
            self,
            ports.storage,
            ports.client,
            ports.crypto,
            ports.rng,
            ports.held_citations,
            target.app_kind,
            target.local_id,
            target.document_id.as_str(),
            target.now_iso,
        )
    }

    fn check_doubtful_deletions(
        &mut self,
        mut ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        target: DoubtfulCheckTarget<'_>,
    ) -> Result<(), SyncError> {
        run_doubtful_check(self, &mut ports, target)
    }

    fn read_signed_state(
        &mut self,
        ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        step: &mut SignedReadStep,
        now_iso: &str,
    ) -> Result<SignedReadOutcome, SyncError> {
        run_step_machine_blocking(
            self,
            ports.storage,
            ports.client,
            ports.crypto,
            ports.rng,
            ports.held_citations,
            now_iso,
            |deps, incoming| step.step(deps, incoming),
        )
    }

    fn invalidate_projection_caches(&mut self) {
        self.clear_prefetched_doc_caches();
    }

    fn sync_attachments(
        &mut self,
        ports: SyncLanePorts<'_, '_, S, H, C, K, R>,
        blob_store: &mut B,
        target: AttachmentSyncTarget<'_>,
    ) -> Result<(), SyncError> {
        execute_attachment_sync(
            self,
            ports.storage,
            ports.client,
            blob_store,
            ports.crypto,
            ports.rng,
            ports.held_citations,
            target.local_id,
            target.document_id.as_str(),
            target.now_iso,
        )
    }

    fn mark_attachment_repair(&mut self, document_id: &str) {
        self.mark_repair_check_document(document_id);
    }

    fn take_attachment_repair_retry(&mut self, document_id: &str) -> bool {
        self.take_repair_retry_document(document_id)
    }
}
