//! RPC handlers for `tearleads.viewmodels.v1.RuntimeViewModelService`
//! (host profile, device reset gate, root bootstrap, provisioned pull,
//! and system bootstrap).

use tearleads_proto::viewmodels::v1::{
    self as proto, AppRuntimeEffect as ProtoAppRuntimeEffect,
    AppRuntimeEventKind as ProtoAppRuntimeEvent, AppRuntimeStatus as ProtoAppRuntimeStatus,
    DeviceResetGateEventKind as ProtoResetEvent, DeviceResetGateStatus as ProtoResetStatus,
    PaneRuntimePolicy as ProtoPanePolicy, PreferredNavigationMode as ProtoNavMode,
    ProvisionedPullEventKind as ProtoPullEvent, ProvisionedPullStatus as ProtoPullStatus,
    ResolveAppHostProfileRequest, ResolveAppHostProfileResponse,
    RootBootstrapEventKind as ProtoRootEvent, RootBootstrapStatus as ProtoRootStatus,
    SystemBootstrapEventKind as ProtoSysEvent, SystemBootstrapStatus as ProtoSysStatus,
    TransitionAppRuntimeRequest, TransitionAppRuntimeResponse,
    TransitionContainerInterestBindingRequest, TransitionContainerInterestBindingResponse,
    TransitionDeviceResetGateRequest, TransitionDeviceResetGateResponse,
    TransitionProvisionedPullRequest, TransitionProvisionedPullResponse,
    TransitionReconciliationPassRequest, TransitionReconciliationPassResponse,
    TransitionRootBootstrapRequest, TransitionRootBootstrapResponse, TransitionSeedRunnerRequest,
    TransitionSeedRunnerResponse, TransitionServerEventsConnectionRequest,
    TransitionServerEventsConnectionResponse, TransitionSystemBootstrapRequest,
    TransitionSystemBootstrapResponse,
};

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

pub(crate) struct RuntimeViewModelHandler;

fn invalid(msg: &str) -> ViewModelError {
    ViewModelError::InvalidArgument(msg.to_owned())
}

impl proto::RuntimeViewModelServiceHandler for RuntimeViewModelHandler {
    type Error = ViewModelError;

    fn resolve_app_host_profile(
        &self,
        req: ResolveAppHostProfileRequest,
    ) -> Result<ResolveAppHostProfileResponse, Self::Error> {
        let profile = resolve_app_host_profile(&req.variant)?;
        let pane_runtime_policy = match profile.pane_runtime_policy {
            PaneRuntimePolicy::Shared => ProtoPanePolicy::Shared,
            PaneRuntimePolicy::Isolated => ProtoPanePolicy::Isolated,
        };
        let preferred_navigation_mode = match profile.preferred_navigation_mode {
            PreferredNavigationMode::Routed => ProtoNavMode::Routed,
            PreferredNavigationMode::Windowed => ProtoNavMode::Windowed,
        };
        Ok(ResolveAppHostProfileResponse {
            variant_id: profile.variant_id.to_owned(),
            default_split: profile.default_split,
            pane_runtime_policy: pane_runtime_policy.into(),
            preferred_navigation_mode: preferred_navigation_mode.into(),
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
        req: TransitionDeviceResetGateRequest,
    ) -> Result<TransitionDeviceResetGateResponse, Self::Error> {
        let current = match ProtoResetStatus::try_from(req.status) {
            Ok(ProtoResetStatus::Joining) => DeviceResetGateState::Joining,
            Ok(ProtoResetStatus::Ready) => DeviceResetGateState::Ready,
            Ok(ProtoResetStatus::Resetting) => DeviceResetGateState::Resetting,
            Ok(ProtoResetStatus::Failed) => DeviceResetGateState::Failed {
                message: req.current_message,
            },
            Ok(ProtoResetStatus::ResetElsewhere) => DeviceResetGateState::ResetElsewhere,
            _ => return Err(invalid("invalid DeviceResetGateStatus")),
        };
        let event = match ProtoResetEvent::try_from(req.event_kind) {
            Ok(ProtoResetEvent::PageLockHeld) => DeviceResetGateEvent::PageLockHeld {
                reset_requested: req.reset_requested,
            },
            Ok(ProtoResetEvent::ResetCompleted) => DeviceResetGateEvent::ResetCompleted,
            Ok(ProtoResetEvent::ResetFailed) => DeviceResetGateEvent::ResetFailed {
                message: req.event_message,
            },
            _ => return Err(invalid("invalid DeviceResetGateEventKind")),
        };
        let (next, changed) = transition_device_reset_gate(current, event);
        let (status, message) = match next {
            DeviceResetGateState::Joining => (ProtoResetStatus::Joining, String::new()),
            DeviceResetGateState::Ready => (ProtoResetStatus::Ready, String::new()),
            DeviceResetGateState::Resetting => (ProtoResetStatus::Resetting, String::new()),
            DeviceResetGateState::Failed { message } => (ProtoResetStatus::Failed, message),
            DeviceResetGateState::ResetElsewhere => {
                (ProtoResetStatus::ResetElsewhere, String::new())
            }
        };
        Ok(TransitionDeviceResetGateResponse {
            status: status.into(),
            message,
            changed,
        })
    }

    fn transition_root_bootstrap(
        &self,
        req: TransitionRootBootstrapRequest,
    ) -> Result<TransitionRootBootstrapResponse, Self::Error> {
        let status = match ProtoRootStatus::try_from(req.status) {
            Ok(ProtoRootStatus::Idle) => RootBootstrapStatus::Idle,
            Ok(ProtoRootStatus::Running) => RootBootstrapStatus::Running,
            Ok(ProtoRootStatus::WaitingBusy) => RootBootstrapStatus::WaitingBusy,
            Ok(ProtoRootStatus::Settled) => RootBootstrapStatus::Settled,
            _ => return Err(invalid("invalid RootBootstrapStatus")),
        };
        let event = match ProtoRootEvent::try_from(req.event_kind) {
            Ok(ProtoRootEvent::Start) => RootBootstrapEvent::Start,
            Ok(ProtoRootEvent::Wanted) => RootBootstrapEvent::Wanted {
                same_attempt: req.same_attempt,
            },
            Ok(ProtoRootEvent::Lapse) => RootBootstrapEvent::Lapse,
            Ok(ProtoRootEvent::Reset) => RootBootstrapEvent::Reset,
            Ok(ProtoRootEvent::Settled) => RootBootstrapEvent::Settled {
                same_attempt: req.same_attempt,
            },
            Ok(ProtoRootEvent::Busy) => RootBootstrapEvent::Busy {
                same_attempt: req.same_attempt,
            },
            Ok(ProtoRootEvent::Failed) => RootBootstrapEvent::Failed {
                same_attempt: req.same_attempt,
            },
            Ok(ProtoRootEvent::BusyPauseEnded) => RootBootstrapEvent::BusyPauseEnded {
                same_attempt: req.same_attempt,
            },
            _ => return Err(invalid("invalid RootBootstrapEventKind")),
        };
        let out = transition_root_bootstrap(status, req.wanted, event);
        let next_status = match out.status {
            RootBootstrapStatus::Idle => ProtoRootStatus::Idle,
            RootBootstrapStatus::Running => ProtoRootStatus::Running,
            RootBootstrapStatus::WaitingBusy => ProtoRootStatus::WaitingBusy,
            RootBootstrapStatus::Settled => ProtoRootStatus::Settled,
        };
        Ok(TransitionRootBootstrapResponse {
            status: next_status.into(),
            wanted: out.wanted,
            use_event_attempt: out.use_event_attempt,
            changed: out.changed,
        })
    }

    fn transition_server_events_connection(
        &self,
        req: TransitionServerEventsConnectionRequest,
    ) -> Result<TransitionServerEventsConnectionResponse, Self::Error> {
        runtime_connection::handle_server_events_connection(&req)
    }

    fn transition_container_interest_binding(
        &self,
        req: TransitionContainerInterestBindingRequest,
    ) -> Result<TransitionContainerInterestBindingResponse, Self::Error> {
        runtime_connection::handle_container_interest_binding(&req)
    }

    fn transition_reconciliation_pass(
        &self,
        req: TransitionReconciliationPassRequest,
    ) -> Result<TransitionReconciliationPassResponse, Self::Error> {
        runtime_connection::handle_reconciliation_pass(&req)
    }

    fn transition_seed_runner(
        &self,
        req: TransitionSeedRunnerRequest,
    ) -> Result<TransitionSeedRunnerResponse, Self::Error> {
        runtime_connection::handle_seed_runner(req)
    }

    fn transition_provisioned_pull(
        &self,
        req: TransitionProvisionedPullRequest,
    ) -> Result<TransitionProvisionedPullResponse, Self::Error> {
        let status = match ProtoPullStatus::try_from(req.status) {
            Ok(ProtoPullStatus::Idle) => ProvisionedPullStatus::Idle,
            Ok(ProtoPullStatus::Surfacing) => ProvisionedPullStatus::Surfacing,
            Ok(ProtoPullStatus::Polling) => ProvisionedPullStatus::Polling,
            Ok(ProtoPullStatus::Settled) => ProvisionedPullStatus::Settled,
            Ok(ProtoPullStatus::Abandoned) => ProvisionedPullStatus::Abandoned,
            _ => return Err(invalid("invalid ProvisionedPullStatus")),
        };
        let event = match ProtoPullEvent::try_from(req.event_kind) {
            Ok(ProtoPullEvent::Start) => ProvisionedPullEvent::Start,
            Ok(ProtoPullEvent::Cancel) => ProvisionedPullEvent::Cancel {
                same_sequence: req.same_sequence,
            },
            Ok(ProtoPullEvent::Surfaced) => ProvisionedPullEvent::Surfaced {
                same_sequence: req.same_sequence,
                has_missing_slots: req.has_missing_slots,
            },
            Ok(ProtoPullEvent::Tick) => ProvisionedPullEvent::Tick {
                same_sequence: req.same_sequence,
                has_missing_slots: req.has_missing_slots,
            },
            Ok(ProtoPullEvent::PullSettled) => ProvisionedPullEvent::PullSettled {
                same_pull: req.same_pull,
                listed: req.listed,
            },
            _ => return Err(invalid("invalid ProvisionedPullEventKind")),
        };
        let out = transition_provisioned_pull(status, req.listings, req.has_pull, req.ticks, event);
        let next_status = match out.status {
            ProvisionedPullStatus::Idle => ProtoPullStatus::Idle,
            ProvisionedPullStatus::Surfacing => ProtoPullStatus::Surfacing,
            ProvisionedPullStatus::Polling => ProtoPullStatus::Polling,
            ProvisionedPullStatus::Settled => ProtoPullStatus::Settled,
            ProvisionedPullStatus::Abandoned => ProtoPullStatus::Abandoned,
        };
        Ok(TransitionProvisionedPullResponse {
            status: next_status.into(),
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
        req: TransitionSystemBootstrapRequest,
    ) -> Result<TransitionSystemBootstrapResponse, Self::Error> {
        let status = match ProtoSysStatus::try_from(req.status) {
            Ok(ProtoSysStatus::Idle) => SystemBootstrapStatus::Idle,
            Ok(ProtoSysStatus::Waiting) => SystemBootstrapStatus::Waiting,
            Ok(ProtoSysStatus::Running) => SystemBootstrapStatus::Running,
            Ok(ProtoSysStatus::Ready) => SystemBootstrapStatus::Ready,
            Ok(ProtoSysStatus::Error) => SystemBootstrapStatus::Error,
            Ok(ProtoSysStatus::AwaitingAccount) => SystemBootstrapStatus::AwaitingAccount,
            _ => return Err(invalid("invalid SystemBootstrapStatus")),
        };
        let event = match ProtoSysEvent::try_from(req.event_kind) {
            Ok(ProtoSysEvent::Disable) => SystemBootstrapEvent::Disable,
            Ok(ProtoSysEvent::InputMissing) => SystemBootstrapEvent::InputMissing,
            Ok(ProtoSysEvent::TargetComplete) => SystemBootstrapEvent::TargetComplete,
            Ok(ProtoSysEvent::RunStarted) => SystemBootstrapEvent::RunStarted,
            Ok(ProtoSysEvent::RunSucceeded) => SystemBootstrapEvent::RunSucceeded,
            Ok(ProtoSysEvent::RunIncomplete) => SystemBootstrapEvent::RunIncomplete,
            Ok(ProtoSysEvent::RunBusy) => SystemBootstrapEvent::RunBusy,
            Ok(ProtoSysEvent::BusyPauseEnded) => SystemBootstrapEvent::BusyPauseEnded,
            Ok(ProtoSysEvent::ContactsPersisted) => SystemBootstrapEvent::ContactsPersisted,
            Ok(ProtoSysEvent::WakeConsumed) => SystemBootstrapEvent::WakeConsumed,
            Ok(ProtoSysEvent::RunFailed) => SystemBootstrapEvent::RunFailed,
            Ok(ProtoSysEvent::RunAccountUnknown) => SystemBootstrapEvent::RunAccountUnknown,
            Ok(ProtoSysEvent::AccountPauseEnded) => SystemBootstrapEvent::AccountPauseEnded,
            Ok(ProtoSysEvent::RunSuperseded) => SystemBootstrapEvent::RunSuperseded {
                input_missing: req.input_missing,
            },
            _ => return Err(invalid("invalid SystemBootstrapEventKind")),
        };
        let snap = SystemBootstrapSnapshot {
            status,
            has_completed: req.has_completed,
            has_attempt: req.has_attempt,
            busy_retry_pending: req.busy_retry_pending,
            wake_pending: req.wake_pending,
        };
        let out = transition_system_bootstrap(snap, event, req.same_run);
        let next_status = match out.status {
            SystemBootstrapStatus::Idle => ProtoSysStatus::Idle,
            SystemBootstrapStatus::Waiting => ProtoSysStatus::Waiting,
            SystemBootstrapStatus::Running => ProtoSysStatus::Running,
            SystemBootstrapStatus::Ready => ProtoSysStatus::Ready,
            SystemBootstrapStatus::Error => ProtoSysStatus::Error,
            SystemBootstrapStatus::AwaitingAccount => ProtoSysStatus::AwaitingAccount,
        };
        Ok(TransitionSystemBootstrapResponse {
            status: next_status.into(),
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
        req: TransitionAppRuntimeRequest,
    ) -> Result<TransitionAppRuntimeResponse, Self::Error> {
        let status = match ProtoAppRuntimeStatus::try_from(req.status) {
            Ok(ProtoAppRuntimeStatus::Locked) => AppRuntimeStatus::Locked,
            Ok(ProtoAppRuntimeStatus::Keyless) => AppRuntimeStatus::Keyless,
            Ok(ProtoAppRuntimeStatus::OpeningEngine) => AppRuntimeStatus::OpeningEngine,
            Ok(ProtoAppRuntimeStatus::RestoringSession) => AppRuntimeStatus::RestoringSession,
            Ok(ProtoAppRuntimeStatus::Bootstrapping) => AppRuntimeStatus::Bootstrapping,
            Ok(ProtoAppRuntimeStatus::Ready) => AppRuntimeStatus::Ready,
            Ok(ProtoAppRuntimeStatus::Error) => AppRuntimeStatus::Error,
            _ => return Err(invalid("invalid AppRuntimeStatus")),
        };
        let event = match ProtoAppRuntimeEvent::try_from(req.event_kind) {
            Ok(ProtoAppRuntimeEvent::Lock) => AppRuntimeEvent::Lock,
            Ok(ProtoAppRuntimeEvent::Unlock) => AppRuntimeEvent::Unlock {
                has_identity: req.has_identity,
            },
            Ok(ProtoAppRuntimeEvent::IdentitySelected) => AppRuntimeEvent::IdentitySelected,
            Ok(ProtoAppRuntimeEvent::IdentitySwitched) => AppRuntimeEvent::IdentitySwitched,
            Ok(ProtoAppRuntimeEvent::IdentityCleared) => AppRuntimeEvent::IdentityCleared,
            Ok(ProtoAppRuntimeEvent::EngineOpened) => AppRuntimeEvent::EngineOpened {
                generation: req.event_generation,
            },
            Ok(ProtoAppRuntimeEvent::EngineOpenFailed) => AppRuntimeEvent::EngineOpenFailed {
                generation: req.event_generation,
            },
            Ok(ProtoAppRuntimeEvent::SessionRestored) => AppRuntimeEvent::SessionRestored {
                generation: req.event_generation,
            },
            Ok(ProtoAppRuntimeEvent::SessionRestoreFailed) => {
                AppRuntimeEvent::SessionRestoreFailed {
                    generation: req.event_generation,
                }
            }
            Ok(ProtoAppRuntimeEvent::BootstrapCompleted) => AppRuntimeEvent::BootstrapCompleted {
                generation: req.event_generation,
            },
            Ok(ProtoAppRuntimeEvent::BootstrapFailed) => AppRuntimeEvent::BootstrapFailed {
                generation: req.event_generation,
            },
            Ok(ProtoAppRuntimeEvent::Retry) => AppRuntimeEvent::Retry {
                has_identity: req.has_identity,
            },
            _ => return Err(invalid("invalid AppRuntimeEventKind")),
        };
        let out = transition_app_runtime(
            AppRuntimeSnapshot {
                status,
                generation: req.generation,
            },
            event,
        );
        let next_status = match out.status {
            AppRuntimeStatus::Locked => ProtoAppRuntimeStatus::Locked,
            AppRuntimeStatus::Keyless => ProtoAppRuntimeStatus::Keyless,
            AppRuntimeStatus::OpeningEngine => ProtoAppRuntimeStatus::OpeningEngine,
            AppRuntimeStatus::RestoringSession => ProtoAppRuntimeStatus::RestoringSession,
            AppRuntimeStatus::Bootstrapping => ProtoAppRuntimeStatus::Bootstrapping,
            AppRuntimeStatus::Ready => ProtoAppRuntimeStatus::Ready,
            AppRuntimeStatus::Error => ProtoAppRuntimeStatus::Error,
        };
        let effect = match out.effect {
            AppRuntimeEffect::None => ProtoAppRuntimeEffect::None,
            AppRuntimeEffect::OpenEngine => ProtoAppRuntimeEffect::OpenEngine,
            AppRuntimeEffect::CloseEngine => ProtoAppRuntimeEffect::CloseEngine,
            AppRuntimeEffect::RestoreSession => ProtoAppRuntimeEffect::RestoreSession,
            AppRuntimeEffect::BootstrapSystem => ProtoAppRuntimeEffect::BootstrapSystem,
        };
        Ok(TransitionAppRuntimeResponse {
            status: next_status.into(),
            generation: out.generation,
            effect: effect.into(),
            use_event_error: out.use_event_error,
            changed: out.changed,
        })
    }
}
