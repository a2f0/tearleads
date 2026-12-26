//! Blocking `AttachmentSync` lane entry point for
//! [`super::executor::DefaultSyncLaneExecutor`], driving
//! [`super::step_attach::AttachmentSyncStepMachine`] synchronously over
//! [`super::http::SyncHttpClient`] so `DefaultSyncLaneExecutor` (native/live-API
//! parity) and `tearleads-engine-wasm` share the same step-machine path.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::blobs::BlobStorePort;

use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::step_attach::AttachmentSyncStepMachine;
use super::step_http::run_step_machine_blocking_with_blobs;

/// Executes one complete `AttachmentSync` lane pass by driving
/// [`AttachmentSyncStepMachine`] synchronously over `client`.
#[allow(clippy::too_many_arguments)]
pub(super) fn execute_attachment_sync<S, H, B, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    blob_store: &mut B,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    B: BlobStorePort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let check_repair = exec.take_repair_check_document(document_id);
    let mut machine =
        AttachmentSyncStepMachine::new(local_id, document_id).with_check_repair(check_repair);
    run_step_machine_blocking_with_blobs(
        exec,
        storage,
        blob_store,
        client,
        crypto,
        rng,
        held_citations,
        now_iso,
        |deps, incoming| machine.step(deps, incoming),
    )
}
