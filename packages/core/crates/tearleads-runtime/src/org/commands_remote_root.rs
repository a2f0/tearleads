//! Runs the operations of the root console (`remoteRootAdmin`).

use serde_json::Value;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::root::{RootAdminContext, RootAdminOp, root_admin};
use tearleads_engine::sync::SyncError;

use crate::host_bridge::FixedClock;
use crate::sync::sync_effects::StepHttpPort;

/// An operation, and whether the session may use the root console.
#[derive(Debug)]
pub(crate) struct RootAdminSpec {
    pub(crate) is_root: bool,
    pub(crate) op: RootAdminOp,
}

impl RootAdminSpec {
    pub(crate) const fn operation_name(&self) -> &'static str {
        self.operation().wire_name()
    }
}

pub(crate) fn execute_root_admin(
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &RootAdminSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let answer = root_admin(RootAdminContext::new(spec.is_root), client, &spec.op)?;
    Ok((answer, Vec::new()))
}
