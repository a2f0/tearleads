//! Blocking `AttachmentSync` lane entry point for
//! [`crate::sync::runner::executor::DefaultSyncLaneExecutor`], driving
//! [`crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine`] synchronously over
//! [`crate::sync::transport::http::SyncHttpClient`] so `DefaultSyncLaneExecutor` (native/live-API
//! parity) and `tearleads-engine-wasm` share the same step-machine path.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::blobs::BlobStorePort;

use crate::sync::SyncError;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine;
use crate::sync::steps::step_http::run_step_machine_blocking_with_blobs;
use crate::sync::transport::coordinator_types::{AttachmentSyncTarget, SyncLanePorts};

/// Executes one complete `AttachmentSync` lane pass by driving
/// [`AttachmentSyncStepMachine`] synchronously over `ports.client`.
pub(in crate::sync) fn execute_attachment_sync<S, H, B, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    blob_store: &mut B,
    target: AttachmentSyncTarget<'_>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let document_id = target.document_id.as_str();
    let check_repair = exec.take_repair_check_document(document_id);
    exec.repair_retry_documents.remove(document_id);
    let mut machine = AttachmentSyncStepMachine::new(target.local_id, document_id)
        .with_check_repair(check_repair);
    let res = run_step_machine_blocking_with_blobs(
        exec,
        ports.storage,
        blob_store,
        ports.client,
        ports.crypto,
        ports.rng,
        ports.held_citations,
        target.now_iso,
        |deps, incoming| machine.step(deps, incoming),
    );
    if machine.needs_repair_retry() {
        let _ = exec.repair_retry_documents.insert(document_id.to_owned());
    }
    res
}

impl DefaultSyncLaneExecutor {
    pub(in crate::sync) fn mark_repair_check_document(&mut self, document_id: &str) {
        let _ = self.repair_check_documents.insert(document_id.to_owned());
    }

    pub(in crate::sync) fn take_repair_check_document(&mut self, document_id: &str) -> bool {
        self.repair_check_documents.remove(document_id)
    }

    pub(in crate::sync) fn take_repair_retry_document(&mut self, document_id: &str) -> bool {
        self.repair_retry_documents.remove(document_id)
    }
}
