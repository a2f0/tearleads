//! Tape-step spec dispatcher shared by `commands_remote`.

use std::cell::Cell;

use serde_json::Value;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::{DefaultSyncLaneExecutor, PinnedProjections};
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::mutations::purge_request_limit;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::commands_container_delete_purge::execute_container_delete_purge;
use crate::commands_remote_auth::execute_auth_workflow;
use crate::commands_remote_auth_login::AuthRuntimeScratch;
use crate::commands_remote_containers::execute_container_mutation;
use crate::commands_remote_containers::share::refuse_unknown_person;
use crate::commands_remote_org::execute_org_workflow;
#[cfg(feature = "billing")]
use crate::commands_remote_org_billing::{execute_org_billing, execute_root_billing_admin};
use crate::commands_remote_root::execute_root_admin;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::remote_tape::RemoteTapeSpec;
use crate::sync_effects::StepHttpPort;

pub(crate) struct TapeStepInput<'a> {
    pub(crate) spec: &'a RemoteTapeSpec,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: &'a str,
    pub(crate) initial_held: Option<&'a HeldProjectionCitations>,
    pub(crate) pinned: Option<&'a PinnedProjections>,
    /// What this device refused in a step that went on all the same.
    pub(crate) refused: Cell<Option<SyncError>>,
    /// Whether an auth workflow step has already signed in before yielding.
    pub(crate) signed_in: Cell<bool>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn dispatch_tape_spec<H: EngineHostCallbacks>(
    tx: &mut HostStoragePort<'_, H>,
    api_origin: &str,
    session_snapshot: Option<&SessionContext>,
    http: &mut StepHttpPort,
    clock: FixedClock,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    auth: Option<&mut AuthRuntimeScratch>,
    input: &TapeStepInput<'_>,
    last_ok_body: Option<&[u8]>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let answered = http.answered_count();
    let mut sync_client = SyncHttpClient::new(api_origin, http, &clock)?;
    sync_client.set_preparation_wait_hook(|_| {});
    if let Some(s) = session_snapshot {
        sync_client.set_session(s.clone())?;
    }
    match input.spec {
        RemoteTapeSpec::ContainerMutation(s) => {
            let refused = &input.refused;
            let now_iso = input.now_iso;
            let mut admin = AdminHttpClient::from_sync_client(sync_client);
            if let Some(refusal) = refuse_unknown_person(tx, &mut admin, s, now_iso)? {
                return Ok(refusal);
            }
            execute_container_mutation(
                tx,
                admin.as_sync_client_mut(),
                rng,
                held,
                executor,
                s,
                refused,
                now_iso,
            )
        }
        RemoteTapeSpec::ContainerDeletePurge(s) => execute_container_delete_purge(
            tx,
            &mut sync_client,
            rng,
            held,
            executor,
            s,
            purge_request_limit(answered, tx.now_ms().saturating_sub(input.now_ms)),
            input.now_iso,
        ),
        RemoteTapeSpec::AuthWorkflow(s) => {
            let scratch =
                auth.ok_or_else(|| SyncError::Protocol("missing auth runtime scratch".to_owned()))?;
            let res = execute_auth_workflow(
                tx,
                &mut sync_client,
                rng,
                executor,
                scratch,
                s,
                input.now_iso,
            );
            if scratch.has_signed_in {
                input.signed_in.set(true);
            }
            res
        }
        RemoteTapeSpec::OrgWorkflow(s) => {
            let mut admin = AdminHttpClient::from_sync_client(sync_client);
            execute_org_workflow(
                tx,
                &mut admin,
                rng,
                held,
                executor,
                s,
                input.now_ms,
                input.now_iso,
                last_ok_body,
            )
        }
        RemoteTapeSpec::RootAdmin(s) => {
            let mut admin = AdminHttpClient::from_sync_client(sync_client);
            execute_root_admin(&mut admin, s, last_ok_body)
        }
        #[cfg(feature = "billing")]
        RemoteTapeSpec::BillingWorkflow(s) => {
            let mut admin = AdminHttpClient::from_sync_client(sync_client);
            execute_org_billing(
                &mut admin,
                &s.organization_id,
                &s.action,
                input.now_ms,
                last_ok_body,
            )
        }
        #[cfg(feature = "billing")]
        RemoteTapeSpec::RootBillingAdmin(s) => {
            let mut admin = AdminHttpClient::from_sync_client(sync_client);
            execute_root_billing_admin(&mut admin, s, last_ok_body)
        }
    }
}
