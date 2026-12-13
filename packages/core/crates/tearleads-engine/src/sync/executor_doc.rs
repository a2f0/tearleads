//! Blocking `DocumentSync` lane entry point for [`super::executor::DefaultSyncLaneExecutor`],
//! driving [`super::step_doc::DocumentSyncStepMachine`] synchronously over
//! [`super::http::SyncHttpClient`] so `DefaultSyncLaneExecutor` (native/live-API
//! parity) and `tearleads-engine-wasm` share the same step-machine path.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::http::SyncHttpClient;
use super::projections_citations::HeldProjectionCitations;
use super::step_doc::DocumentSyncStepMachine;
use super::step_http::run_step_machine_blocking;

pub(super) const MAX_STATE_STALE_RETRIES: u32 = 3;

/// Executes one complete `DocumentSync` lane pass by driving
/// [`DocumentSyncStepMachine`] synchronously over `client`.
#[allow(clippy::too_many_arguments)]
pub(super) fn execute_document_sync<S, H, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held_citations: &mut HeldProjectionCitations,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut machine = DocumentSyncStepMachine::new(app_kind, local_id, document_id);
    run_step_machine_blocking(
        exec,
        storage,
        client,
        crypto,
        rng,
        held_citations,
        now_iso,
        |deps, incoming| machine.step(deps, incoming),
    )
}
