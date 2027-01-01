//! RPC handlers for `tearleads.viewmodels.v1.RuntimeViewModelService`
//! (host profile, device reset gate, root bootstrap, provisioned pull,
//! and system bootstrap).

use tearleads_proto::viewmodels::v1 as proto;
use tearleads_proto::{WireEnum, forward_rpcs, read_variant, wire_enums, write_variant};

use super::runtime_connection;
use crate::ViewModelError;
use crate::runtime::app_runtime::{
    AppRuntimeEffect, AppRuntimeEvent, AppRuntimeSnapshot, AppRuntimeStatus, transition_app_runtime,
};
use crate::runtime::bootstrap::{
    DeviceResetGateEvent, DeviceResetGateState, ProvisionedPullEvent, ProvisionedPullStatus,
    RootBootstrapEvent, RootBootstrapStatus, transition_device_reset_gate,
    transition_provisioned_pull, transition_root_bootstrap,
};
use crate::runtime::system_bootstrap::{
    SystemBootstrapEvent, SystemBootstrapSnapshot, SystemBootstrapStatus,
    transition_system_bootstrap,
};
use crate::runtime::{PaneRuntimePolicy, PreferredNavigationMode, resolve_app_host_profile};

wire_enums! {
    RootBootstrapStatus = proto::RootBootstrapStatus { Idle, Running, WaitingBusy, Settled };
    ProvisionedPullStatus = proto::ProvisionedPullStatus {
        Idle, Surfacing, Polling, Settled, Abandoned,
    };
    SystemBootstrapStatus = proto::SystemBootstrapStatus {
        Idle, Waiting, Running, Ready, Error, AwaitingAccount,
    };
    AppRuntimeStatus = proto::AppRuntimeStatus {
        Locked, Keyless, OpeningEngine, RestoringSession, Bootstrapping, Ready, Error,
    };
    PaneRuntimePolicy = proto::PaneRuntimePolicy { Shared, Isolated };
    PreferredNavigationMode = proto::PreferredNavigationMode { Routed, Windowed };
    AppRuntimeEffect = proto::AppRuntimeEffect {
        None, OpenEngine, CloseEngine, RestoreSession, BootstrapSystem,
    };
}

pub(crate) struct RuntimeViewModelHandler;

impl proto::RuntimeViewModelServiceHandler for RuntimeViewModelHandler {
    type Error = ViewModelError;

    fn resolve_app_host_profile(
        &self,
        req: proto::ResolveAppHostProfileRequest,
    ) -> Result<proto::ResolveAppHostProfileResponse, Self::Error> {
        let profile = resolve_app_host_profile(&req.variant)?;
        let pane_runtime_policy = profile.pane_runtime_policy.to_wire();
        let preferred_navigation_mode = profile.preferred_navigation_mode.to_wire();
        Ok(proto::ResolveAppHostProfileResponse {
            variant_id: profile.variant_id.to_owned(),
            default_split: profile.default_split,
            pane_runtime_policy,
            preferred_navigation_mode,
            windows_maximized: profile.windows_maximized,
            auto_generate_identity: profile.features.auto_generate_identity,
            auto_register_identity: profile.features.auto_register_identity,
            explorer_peer_sharing: profile.features.explorer_peer_sharing,
            manual_seeding: profile.features.manual_seeding,
            pane_peer_user_ids: profile.features.pane_peer_user_ids,
            prompt_account_name: profile.features.prompt_account_name,
            seed_peer_identities: profile.features.seed_peer_identities,
        })
    }

    fn transition_device_reset_gate(
        &self,
        req: proto::TransitionDeviceResetGateRequest,
    ) -> Result<proto::TransitionDeviceResetGateResponse, Self::Error> {
        let current = read_variant!(
            req.status,
            proto::DeviceResetGateStatus => DeviceResetGateState {
                Joining, Ready, Resetting,
                Failed { message: req.current_message },
                ResetElsewhere,
            }
        );
        let event = read_variant!(
            req.event_kind,
            proto::DeviceResetGateEventKind => DeviceResetGateEvent {
                PageLockHeld { reset_requested: req.reset_requested },
                ResetCompleted,
                ResetFailed { message: req.event_message },
            }
        );
        let (next, changed) = transition_device_reset_gate(current, event);
        let mut reply = proto::TransitionDeviceResetGateResponse {
            changed,
            ..proto::TransitionDeviceResetGateResponse::default()
        };
        write_variant!(reply, next, DeviceResetGateState => proto::DeviceResetGateStatus {
            Joining, Ready, Resetting,
            Failed { message },
            ResetElsewhere,
        });
        Ok(reply)
    }

    fn transition_root_bootstrap(
        &self,
        req: proto::TransitionRootBootstrapRequest,
    ) -> Result<proto::TransitionRootBootstrapResponse, Self::Error> {
        let status = RootBootstrapStatus::from_wire(req.status)?;
        let event = read_variant!(
            req.event_kind,
            proto::RootBootstrapEventKind => RootBootstrapEvent {
                Start,
                Wanted { same_attempt: req.same_attempt },
                Lapse, Reset,
                Settled { same_attempt: req.same_attempt },
                Busy { same_attempt: req.same_attempt },
                Failed { same_attempt: req.same_attempt },
                BusyPauseEnded { same_attempt: req.same_attempt },
            }
        );
        let out = transition_root_bootstrap(status, req.wanted, event);
        let next_status = out.status.to_wire();
        Ok(proto::TransitionRootBootstrapResponse {
            status: next_status,
            wanted: out.wanted,
            use_event_attempt: out.use_event_attempt,
            changed: out.changed,
        })
    }

    forward_rpcs! {
        proto;
        transition_server_events_connection(TransitionServerEventsConnectionRequest)
            -> TransitionServerEventsConnectionResponse
            = |request| runtime_connection::handle_server_events_connection(&request);
        transition_container_interest_binding(TransitionContainerInterestBindingRequest)
            -> TransitionContainerInterestBindingResponse
            = |request| runtime_connection::handle_container_interest_binding(&request);
        transition_reconciliation_pass(TransitionReconciliationPassRequest)
            -> TransitionReconciliationPassResponse
            = |request| runtime_connection::handle_reconciliation_pass(&request);
        transition_seed_runner(TransitionSeedRunnerRequest) -> TransitionSeedRunnerResponse
            = runtime_connection::handle_seed_runner;
    }

    fn transition_provisioned_pull(
        &self,
        req: proto::TransitionProvisionedPullRequest,
    ) -> Result<proto::TransitionProvisionedPullResponse, Self::Error> {
        let status = ProvisionedPullStatus::from_wire(req.status)?;
        let event = read_variant!(
            req.event_kind,
            proto::ProvisionedPullEventKind => ProvisionedPullEvent {
                Start,
                Cancel { same_sequence: req.same_sequence },
                Surfaced {
                    same_sequence: req.same_sequence,
                    has_missing_slots: req.has_missing_slots,
                },
                Tick { same_sequence: req.same_sequence, has_missing_slots: req.has_missing_slots },
                PullSettled { same_pull: req.same_pull, listed: req.listed },
            }
        );
        let out = transition_provisioned_pull(status, req.listings, req.has_pull, req.ticks, event);
        let next_status = out.status.to_wire();
        Ok(proto::TransitionProvisionedPullResponse {
            status: next_status,
            listings: out.listings,
            has_pull: out.has_pull,
            ticks: out.ticks,
            use_event_sequence: out.use_event_sequence,
            use_event_pull: out.use_event_pull,
            use_event_missing_slots: out.use_event_missing_slots,
            changed: out.changed,
        })
    }

    fn transition_system_bootstrap(
        &self,
        req: proto::TransitionSystemBootstrapRequest,
    ) -> Result<proto::TransitionSystemBootstrapResponse, Self::Error> {
        let status = SystemBootstrapStatus::from_wire(req.status)?;
        let event = read_variant!(
            req.event_kind,
            proto::SystemBootstrapEventKind => SystemBootstrapEvent {
                Disable, InputMissing, TargetComplete, RunStarted, RunSucceeded, RunIncomplete,
                RunBusy, BusyPauseEnded, ContactsPersisted, WakeConsumed, RunFailed,
                RunAccountUnknown, AccountPauseEnded,
                RunSuperseded { input_missing: req.input_missing },
            }
        );
        let snap = SystemBootstrapSnapshot {
            status,
            has_completed: req.has_completed,
            has_attempt: req.has_attempt,
            busy_retry_pending: req.busy_retry_pending,
            wake_pending: req.wake_pending,
        };
        let out = transition_system_bootstrap(snap, event, req.same_run);
        let next_status = out.status.to_wire();
        Ok(proto::TransitionSystemBootstrapResponse {
            status: next_status,
            has_completed: out.has_completed,
            has_attempt: out.has_attempt,
            has_busy_retry_pending: out.has_busy_retry_pending,
            busy_retry_pending: out.busy_retry_pending,
            wake_pending: out.wake_pending,
            use_event_run: out.use_event_run,
            use_event_error: out.use_event_error,
            changed: out.changed,
        })
    }

    fn transition_app_runtime(
        &self,
        req: proto::TransitionAppRuntimeRequest,
    ) -> Result<proto::TransitionAppRuntimeResponse, Self::Error> {
        let status = AppRuntimeStatus::from_wire(req.status)?;
        let event = read_variant!(req.event_kind, proto::AppRuntimeEventKind => AppRuntimeEvent {
            Lock,
            Unlock { has_identity: req.has_identity },
            IdentitySelected, IdentitySwitched, IdentityCleared,
            EngineOpened { generation: req.event_generation },
            EngineOpenFailed { generation: req.event_generation },
            SessionRestored { generation: req.event_generation },
            SessionRestoreFailed { generation: req.event_generation },
            BootstrapCompleted { generation: req.event_generation },
            BootstrapFailed { generation: req.event_generation },
            Retry { has_identity: req.has_identity },
        });
        let out = transition_app_runtime(
            AppRuntimeSnapshot {
                status,
                generation: req.generation,
            },
            event,
        );
        let next_status = out.status.to_wire();
        let effect = out.effect.to_wire();
        Ok(proto::TransitionAppRuntimeResponse {
            status: next_status,
            generation: out.generation,
            effect,
            use_event_error: out.use_event_error,
            changed: out.changed,
        })
    }
}
