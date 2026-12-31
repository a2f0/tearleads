//! Tape-step spec dispatcher shared by `commands_remote`.

use std::cell::Cell;

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::transparency::TransparencyTrustManifest;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::executor::{DefaultSyncLaneExecutor, PinnedProjections};
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};
use tearleads_engine::sync::mutations::purge_request_limit;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;

use crate::auth::commands_remote_auth::{AuthWorkflowExecCtx, execute_auth_workflow};
use crate::auth::commands_remote_auth_login::AuthRuntimeScratch;
use crate::auth::commands_remote_auth_parse::AuthWorkflowSpec;
use crate::containers::commands_container_delete_purge::execute_container_delete_purge;
use crate::containers::commands_remote_containers::share::refuse_unknown_person;
use crate::containers::commands_remote_containers::{
    ContainerMutationExecCtx, execute_container_mutation,
};
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
use crate::org::commands_remote_org::execute_org_workflow;
#[cfg(feature = "billing")]
use crate::org::commands_remote_org_billing::{execute_org_billing, execute_root_billing_admin};
use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::org::commands_remote_org_mutations::OrgWorkflowExecCtx;
use crate::org::commands_remote_root::execute_root_admin;
use crate::org::personal_org_rotation_retry::PersonalOrgRotationEvent;
use crate::remote::remote_tape::RemoteTapeSpec;
use crate::sync::sync_effects::StepHttpPort;
use crate::sync::sync_runtime::WasmSyncRuntime;

pub(crate) struct TapeStepInput<'a> {
    pub(crate) spec: &'a RemoteTapeSpec,
    pub(crate) now_ms: u64,
    pub(crate) now_iso: &'a str,
    pub(crate) transparency_manifest: Option<&'a TransparencyTrustManifest>,
    pub(crate) initial_held: Option<&'a HeldProjectionCitations>,
    pub(crate) pinned: Option<&'a PinnedProjections>,
    pub(crate) hinted_user_key_epochs: Option<&'a StringMap<u32>>,
    /// What this device refused in a step that went on all the same.
    pub(crate) refused: Cell<Option<SyncError>>,
    /// Whether an auth workflow step has already signed in before yielding.
    pub(crate) signed_in: Cell<bool>,
    /// Whether `RemoveDevice` already committed `PUT /auth/device-state` and entered inline rotation.
    pub(crate) removal_committed: Cell<bool>,
}

pub(crate) struct TapeDispatchPorts<'a, 's, 'r, H: EngineHostCallbacks> {
    pub(crate) tx: &'a mut HostStoragePort<'s, H>,
    pub(crate) http: &'a mut StepHttpPort,
    pub(crate) clock: FixedClock,
    pub(crate) rng: &'a mut HostRng<'r, H>,
    pub(crate) held: &'a mut HeldProjectionCitations,
}

impl<'a, 's, 'r, H: EngineHostCallbacks> TapeDispatchPorts<'a, 's, 'r, H> {
    pub(crate) fn new(
        tx: &'a mut HostStoragePort<'s, H>,
        http: &'a mut StepHttpPort,
        clock: FixedClock,
        rng: &'a mut HostRng<'r, H>,
        held: &'a mut HeldProjectionCitations,
    ) -> Self {
        Self {
            tx,
            http,
            clock,
            rng,
            held,
        }
    }
}

fn container_exec_ctx<'a, 's, 'c, 'r, H: EngineHostCallbacks>(
    storage: &'a mut HostStoragePort<'s, H>,
    client: &'a mut SyncHttpClient<'c, StepHttpPort, FixedClock>,
    rng: &'a mut HostRng<'r, H>,
    held: &'a mut HeldProjectionCitations,
    executor: Option<&'a mut DefaultSyncLaneExecutor>,
) -> ContainerMutationExecCtx<'a, 's, 'c, 'r, H> {
    ContainerMutationExecCtx {
        storage,
        client,
        rng,
        held,
        executor,
    }
}

fn build_tape_sync_client<'a>(
    api_origin: &str,
    session_snapshot: Option<&SessionContext>,
    http: &'a mut StepHttpPort,
    clock: &'a FixedClock,
    executor: Option<&DefaultSyncLaneExecutor>,
    input: &TapeStepInput<'_>,
) -> Result<SyncHttpClient<'a, StepHttpPort, FixedClock>, SyncError> {
    let mut sync_client = SyncHttpClient::new(api_origin, http, clock)?;
    sync_client.set_transparency_manifest(input.transparency_manifest.cloned());
    sync_client.set_preparation_wait_hook(|_| {});
    if let Some(s) = session_snapshot {
        sync_client.set_session(s.clone())?;
    }
    if let Some(exec) = executor {
        sync_client.merge_transparency_coords(exec.verified_transparency_coords());
    }
    Ok(sync_client)
}

pub(crate) fn dispatch_tape_spec<H: EngineHostCallbacks>(
    ports: &mut TapeDispatchPorts<'_, '_, '_, H>,
    api_origin: &str,
    session_snapshot: Option<&SessionContext>,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    auth: Option<&mut AuthRuntimeScratch>,
    input: &TapeStepInput<'_>,
    last_ok_body: Option<&[u8]>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let answered = ports.http.answered_count();
    let mut sync_client = build_tape_sync_client(
        api_origin,
        session_snapshot,
        ports.http,
        &ports.clock,
        executor.as_deref(),
        input,
    )?;
    match input.spec {
        RemoteTapeSpec::ContainerMutation(s) => {
            let mut admin = AdminHttpClient::from_sync_client(sync_client);
            if let Some(refusal) = refuse_unknown_person(ports.tx, &mut admin, s, input.now_iso)? {
                return Ok(refusal);
            }
            let ctx = container_exec_ctx(
                ports.tx,
                admin.as_sync_client_mut(),
                ports.rng,
                ports.held,
                executor,
            );
            execute_container_mutation(ctx, s, &input.refused, input.now_iso)
        }
        RemoteTapeSpec::ContainerDeletePurge(s) => {
            let max_requests =
                purge_request_limit(answered, ports.tx.now_ms().saturating_sub(input.now_ms));
            let ctx =
                container_exec_ctx(ports.tx, &mut sync_client, ports.rng, ports.held, executor);
            execute_container_delete_purge(ctx, s, max_requests, input.now_iso)
        }
        RemoteTapeSpec::AuthWorkflow(s) => {
            let scratch =
                auth.ok_or_else(|| SyncError::Protocol("missing auth runtime scratch".to_owned()))?;
            let mut admin = AdminHttpClient::from_sync_client(sync_client);
            let res = execute_auth_workflow(
                AuthWorkflowExecCtx {
                    storage: ports.tx,
                    admin: &mut admin,
                    rng: ports.rng,
                    held: ports.held,
                    executor,
                    auth_scratch: scratch,
                    now_ms: input.now_ms,
                    now_iso: input.now_iso,
                },
                s,
                &input.removal_committed,
            );
            if scratch.has_signed_in {
                input.signed_in.set(true);
            }
            res
        }
        RemoteTapeSpec::OrgWorkflow(s) => {
            let mut admin = AdminHttpClient::from_sync_client(sync_client);
            execute_org_workflow(
                OrgWorkflowExecCtx {
                    storage: ports.tx,
                    client: &mut admin,
                    rng: ports.rng,
                    held: ports.held,
                    executor,
                    now_ms: input.now_ms,
                    now_iso: input.now_iso,
                },
                s,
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

/// Applies post-commit runtime side effects (local personal-org rotation checks,
/// live executor enrollment key refreshes, and trust-commit notifications) for
/// auth and organization tape workflows.
pub(crate) fn note_committed_auth_or_org_effects<H: EngineHostCallbacks>(
    rt: &mut WasmSyncRuntime,
    host: &H,
    spec: &RemoteTapeSpec,
) {
    if matches!(
        spec,
        RemoteTapeSpec::AuthWorkflow(auth)
            if matches!(
                **auth,
                AuthWorkflowSpec::Login(_)
                    | AuthWorkflowSpec::FinishDevicePairing(_)
                    | AuthWorkflowSpec::EnrollDevice(_)
                    | AuthWorkflowSpec::RecoverWithSeedPhrase(_)
            )
    ) {
        rt.personal_org_rotation
            .apply(PersonalOrgRotationEvent::LocalCheckWanted);
        rt.note_shared_org_rotation_wanted(None, host.now_ms());
    }
    if matches!(
        spec,
        RemoteTapeSpec::AuthWorkflow(auth)
            if matches!(
                **auth,
                AuthWorkflowSpec::Login(_)
                    | AuthWorkflowSpec::RemoveDevice(_)
                    | AuthWorkflowSpec::ApproveDevicePairing(_)
                    | AuthWorkflowSpec::FinishDevicePairing(_)
                    | AuthWorkflowSpec::EnrollDevice(_)
                    | AuthWorkflowSpec::RecoverWithSeedPhrase(_)
            )
    ) || matches!(
        spec,
        RemoteTapeSpec::OrgWorkflow(org)
            if matches!(**org, OrgWorkflowSpec::ProvisionOrganization(_))
                || matches!(
                    **org,
                    OrgWorkflowSpec::FlushPersonalOrgRotation(ref flush)
                        if !flush.include_all_members
                )
    ) {
        crate::sync::commands_sync_creds::refresh_live_executor_enrollment_keys(host, rt);
        rt.note_trust_commit();
    } else if matches!(
        spec,
        RemoteTapeSpec::OrgWorkflow(org)
            if matches!(**org, OrgWorkflowSpec::FlushPersonalOrgRotation(_))
    ) {
        rt.note_trust_commit();
    }
}
