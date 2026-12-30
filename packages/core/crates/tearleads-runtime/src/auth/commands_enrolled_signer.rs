//! Loads the key of this install's enrolled device into a workflow that the page
//! asked the device to sign. The page names the device; it never holds the key.

use std::cell::Cell;

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, get_user_device_enrollment,
};
use tearleads_core::canonical::StringMap;
use tearleads_engine::admin::policy_journal::DeviceSignerScope;
use tearleads_engine::auth::enrolled_signer::{
    EnrolledSigner, enrolled_user_keys, load_enrolled_signer,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::coordinator::SyncEngineConfig;
use tearleads_engine::sync::mutations::{CallerUnwrapKeys, ContainerMutationAuthor};
use zeroize::Zeroizing;

use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostStoragePort};
use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::org::commands_remote_org_parse::LeaveOrgPayload;
use crate::org::groups::commands_remote_org_groups_parse::OwnedPrincipalSigner;
use crate::remote::commands_remote_dispatch::TapeStepInput;
use crate::remote::commands_remote_tape_step::{TapeStepBuffers, record_workflow_keying_incident};
use crate::remote::remote_tape::{
    RecordedHttpStep, RemoteStepOutcome, RemoteTapeSpec, TapeRun, encode_sync_error_payload,
};
use crate::remote::remote_tape_transparency::{
    run_in_transparency_commit_savepoint, settle_rolled_back_taped_violations,
    sync_taped_error_incident_outcome,
};
use crate::sync::commands_sync_creds::{
    SyncAuthorInputCore, refresh_live_executor_enrollment_keys,
};
use crate::sync::sync_effects::{StepHttpPort, TapePhase};
use crate::sync::sync_runtime::WasmSyncRuntime;

const REMOVED: &str = "this device was removed from the user's devices";
const OTHER_DEVICE: &str = "this install is enrolled as another device than the one named";

/// What a workflow still needs before its enrolled device can sign it.
pub(crate) struct AwaitedSigner {
    pub(crate) user_id: String,
    pub(crate) device_id: Option<String>,
}

impl SyncAuthorInputCore {
    fn awaited(&self) -> Option<AwaitedSigner> {
        match self {
            Self::Explicit(_) => None,
            Self::Enrolled {
                signer_user_id,
                device_id,
                ..
            } => Some(AwaitedSigner {
                user_id: signer_user_id.clone(),
                device_id: device_id.clone(),
            }),
        }
    }

    /// The organization the author changes, and the user it signs for.
    pub(crate) const fn identity(&self) -> (&String, &String) {
        match self {
            Self::Explicit(author) => (&author.organization_id, &author.signer_user_id),
            Self::Enrolled {
                organization_id,
                signer_user_id,
                ..
            } => (organization_id, signer_user_id),
        }
    }

    /// The author with its key.
    pub(crate) fn loaded(&self) -> Result<&ContainerMutationAuthor, SyncError> {
        match self {
            Self::Explicit(author) => Ok(author),
            Self::Enrolled { .. } => Err(SyncError::protocol(
                "the enrolled device's signing key was not loaded",
            )),
        }
    }

    /// Makes `signer` the author. Returns the user's keys that the device holds.
    fn load(&mut self, signer: EnrolledSigner) -> StringMap<Zeroizing<Vec<u8>>> {
        let Self::Enrolled {
            organization_id,
            signer_user_id,
            ..
        } = self
        else {
            return StringMap::new();
        };
        *self = Self::Explicit(ContainerMutationAuthor {
            organization_id: std::mem::take(organization_id),
            signer_user_id: std::mem::take(signer_user_id),
            signer_device_id: signer.signer_name,
            signer_public_key: signer.signing_public_key,
            signer_secret_key: signer.signing_secret_key,
        });
        signer.user_secret_keys_by_fingerprint
    }
}

/// Adds the user's keys that this install's enrolled device holds, which the page
/// does not have. They are there before live sync has installed them.
pub(crate) fn add_enrolled_user_keys<S: StoragePort + ?Sized>(
    storage: &mut S,
    config: &SyncEngineConfig,
    keys: &mut CallerUnwrapKeys,
) -> Result<(), SyncError> {
    if let Some(row) = get_user_device_enrollment(storage, &config.api_origin, &config.user_id)?
        && row.status == DeviceEnrollmentStatus::Enrolled
    {
        merge_user_keys(
            &mut keys.user_secret_keys_by_fingerprint,
            enrolled_user_keys(&row)?,
        );
    }
    Ok(())
}

fn merge_user_keys(
    held: &mut StringMap<Zeroizing<Vec<u8>>>,
    enrolled: StringMap<Zeroizing<Vec<u8>>>,
) {
    for (fingerprint, key) in enrolled {
        let _ = held.insert(fingerprint, key);
    }
}

impl RemoteTapeSpec {
    /// The enrolled device whose key this workflow still lacks.
    pub(crate) fn awaited_signer(&self) -> Option<AwaitedSigner> {
        match self {
            Self::ContainerMutation(spec) => spec.author.awaited(),
            Self::OrgWorkflow(spec) => match &**spec {
                OrgWorkflowSpec::GroupCommit(commit) => commit.author.awaited(),
                OrgWorkflowSpec::LeaveOrganization(leave) => match &leave.payload {
                    LeaveOrgPayload::SignWithEnrolledDevice { user_id } => Some(AwaitedSigner {
                        user_id: user_id.clone(),
                        device_id: None,
                    }),
                    _ => None,
                },
                _ => None,
            },
            _ => None,
        }
    }

    /// Gives the workflow its signer, as if the page had sent it.
    pub(crate) fn load_signer(&mut self, signer: EnrolledSigner) {
        match self {
            Self::ContainerMutation(spec) => {
                // The session has the user's keys.
                let _ = spec.author.load(signer);
            }
            Self::OrgWorkflow(spec) => match &mut **spec {
                OrgWorkflowSpec::GroupCommit(commit) => {
                    // A saved commit is opened with the key that signed it.
                    let fingerprint = signer.fingerprint();
                    commit.scope.signing_fingerprint.clone_from(&fingerprint);
                    commit.scope.device_signer = Some(DeviceSignerScope {
                        device_id: signer.device_id.clone(),
                        fingerprint,
                    });
                    let keys = commit.author.load(signer);
                    let held = &mut commit.caller_keys;
                    merge_user_keys(&mut held.user_secret_keys_by_fingerprint, keys);
                }
                OrgWorkflowSpec::LeaveOrganization(leave) => {
                    if let LeaveOrgPayload::SignWithEnrolledDevice { user_id } = &mut leave.payload
                    {
                        leave.payload = LeaveOrgPayload::Sign {
                            signer: OwnedPrincipalSigner {
                                user_id: std::mem::take(user_id),
                                device_id: signer.signer_name,
                                signing_public_key: signer.signing_public_key,
                                signing_secret_key: signer.signing_secret_key,
                            },
                        };
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }
}

impl WasmSyncRuntime {
    /// Runs the next step of a workflow that replays its requests: first what its
    /// signer still needs, then the workflow itself.
    pub(crate) fn run_workflow_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        run: &mut TapeRun,
    ) -> RemoteStepOutcome {
        if let Some(awaited) = run.spec.awaited_signer()
            && let Some(outcome) = self.run_signer_step(host, run, &awaited)
        {
            return outcome;
        }
        let transparency_manifest = self.transparency_manifest().cloned();
        let input = TapeStepInput {
            spec: &run.spec,
            now_ms: run.now_ms,
            now_iso: &run.now_iso,
            transparency_manifest: transparency_manifest.as_ref(),
            initial_held: run.initial_held_citations.as_deref(),
            pinned: run.pinned_projections.as_deref(),
            hinted_user_key_epochs: Some(&run.hinted_user_key_epochs),
            refused: Cell::default(),
            signed_in: Cell::new(false),
            removal_committed: Cell::new(false),
        };
        let outcome = self.run_tape_step(
            host,
            &input,
            TapeStepBuffers {
                completed: &mut run.completed,
                rng_tape: &mut run.rng_tape,
                precommit_replay: &mut run.precommit_replay,
                recite_snapshots: &mut run.recite_snapshots,
                transparency_snapshots: &mut run.transparency_snapshots,
            },
        );
        if matches!(outcome, RemoteStepOutcome::Yield(_)) && input.signed_in.get() {
            let deadline = host.now_ms().saturating_add(
                crate::auth::commands_remote_auth_enroll::LOGIN_ENROLLMENT_TIMEOUT_MS,
            );
            run.enrollment_deadline_ms.get_or_insert(deadline);
        }
        if matches!(outcome, RemoteStepOutcome::Yield(_)) && input.removal_committed.get() {
            let deadline = host.now_ms().saturating_add(
                crate::auth::commands_remote_auth_removal::REMOVAL_ROTATION_TIMEOUT_MS,
            );
            run.removal_rotation_deadline_ms.get_or_insert(deadline);
        }
        // Before the next request is sent, and apart from the step, which a later failure
        // takes back. Each step starts over, and refuses the same again.
        if let Some(mut refusal) = input.refused.take()
            && !std::mem::replace(&mut run.has_recorded_refusal, true)
        {
            let committed = matches!(outcome, RemoteStepOutcome::Finished { ok: true, .. });
            sync_taped_error_incident_outcome(&run.transparency_snapshots, &mut refusal, committed);
            record_workflow_keying_incident(
                &mut HostStoragePort::new(host),
                &self.engine.config().api_origin,
                &run.spec,
                &refusal,
                &run.now_iso,
            );
        }
        outcome
    }

    /// Loads the awaited signer, or reports why the workflow stops here.
    ///
    /// This has a savepoint of its own, and the workflow starts with no requests
    /// behind it. The signer stays the same until the workflow ends, whatever
    /// happens to the stored enrollment in the meantime.
    fn run_signer_step<H: EngineHostCallbacks>(
        &mut self,
        host: &H,
        run: &mut TapeRun,
        awaited: &AwaitedSigner,
    ) -> Option<RemoteStepOutcome> {
        let mut storage = HostStoragePort::new(host);
        let clock = FixedClock(run.now_ms);
        let mut http = StepHttpPort::tape_with_snapshots(
            std::mem::take(&mut run.completed),
            Vec::new(),
            std::mem::take(&mut run.transparency_snapshots),
        );
        let has_manifest = self.transparency_manifest().is_some();
        let loaded = run_in_transparency_commit_savepoint(&mut storage, has_manifest, |tx| {
            let mut client = self.build_step_sync_client(&mut http, &clock)?;
            load_enrolled_signer(
                tx,
                &mut client,
                &PureRustBulkCrypto,
                &awaited.user_id,
                &run.now_iso,
            )
        });
        let (answers, _, mut transparency_snapshots, phase) = http.into_tape_parts_with_snapshots();
        let read_chain = !answers.is_empty();
        let mut invalidate_slices = Vec::new();
        let api_origin = self.engine.config().api_origin.clone();
        let committed = loaded.is_ok();
        settle_rolled_back_taped_violations(
            &mut storage,
            &api_origin,
            crate::remote::remote_operations::incident_operation(run.spec.operation_name()),
            &run.now_iso,
            committed,
            &mut transparency_snapshots,
            None,
        );
        let mut refusal = match loaded {
            Ok(Some(signer))
                if awaited
                    .device_id
                    .as_ref()
                    .is_none_or(|id| *id == signer.device_id) =>
            {
                run.spec.load_signer(signer);
                if read_chain {
                    refresh_live_executor_enrollment_keys(host, self);
                }
                return None;
            }
            Ok(Some(_)) => SyncError::protocol(OTHER_DEVICE),
            Ok(None) => {
                refresh_live_executor_enrollment_keys(host, self);
                // The page shows what this device may do from its enrollment.
                invalidate_slices = vec!["runtime", "system-monitor"];
                SyncError::protocol(REMOVED)
            }
            Err(err) => match phase {
                TapePhase::Captured(request) => {
                    run.completed = answers;
                    run.transparency_snapshots = transparency_snapshots;
                    return Some(RemoteStepOutcome::Yield(request));
                }
                _ => err,
            },
        };
        sync_taped_error_incident_outcome(&transparency_snapshots, &mut refusal, committed);
        record_workflow_keying_incident(
            &mut storage,
            &api_origin,
            &run.spec,
            &refusal,
            &run.now_iso,
        );
        Some(RemoteStepOutcome::Finished {
            ok: false,
            payload: encode_sync_error_payload(
                &refusal,
                answers
                    .iter()
                    .any(RecordedHttpStep::server_may_have_committed),
            ),
            invalidate_slices,
        })
    }
}
