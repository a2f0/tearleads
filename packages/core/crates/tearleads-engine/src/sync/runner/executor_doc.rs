//! Blocking `DocumentSync` lane entry point for [`crate::sync::runner::executor::DefaultSyncLaneExecutor`],
//! driving [`crate::sync::steps::doc::step_doc::DocumentSyncStepMachine`] synchronously over
//! [`crate::sync::transport::http::SyncHttpClient`] so `DefaultSyncLaneExecutor` (native/live-API
//! parity) and `tearleads-engine-wasm` share the same step-machine path.

use crate::sync::SyncError;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::coordinator_types::{DocumentSyncTarget, SyncLanePorts};
use crate::sync::transport::lane_ports::PortTypes;

pub(in crate::sync) const MAX_STATE_STALE_RETRIES: u32 = 3;

/// Executes one complete `DocumentSync` lane pass by driving
/// [`DocumentSyncStepMachine`] synchronously over `ports.client`.
pub(in crate::sync) fn execute_document_sync<P: PortTypes>(
    exec: &mut DefaultSyncLaneExecutor,
    ports: &mut SyncLanePorts<'_, '_, P>,
    target: DocumentSyncTarget<'_>,
) -> Result<(), SyncError> {
    let mut machine = DocumentSyncStepMachine::new(
        target.app_kind,
        target.local_id,
        target.document_id.as_str(),
    );
    run_step_machine_blocking(exec, ports, target.now_iso, |deps, incoming| {
        machine.step(deps, incoming)
    })
}
