use tearleads_proto::Message as _;
use tearleads_proto::v1::{ErrorCode, RpcRequest, RpcResponse, rpc_response};
use tearleads_proto::viewmodels::v1::{
    AppRuntimeEffect, AppRuntimeEventKind, AppRuntimeStatus, ContainerInterestBindingEffect,
    ContainerInterestBindingEventKind, ContainerInterestBindingStatus, DeviceResetGateEventKind,
    DeviceResetGateStatus, PaneRuntimePolicy, PreferredNavigationMode, ProvisionedPullEventKind,
    ProvisionedPullStatus, ReconciliationPassEventKind, ReconciliationPassStatus,
    ResolveAppHostProfileRequest, ResolveAppHostProfileResponse, RootBootstrapEventKind,
    RootBootstrapStatus, SeedActionKind, SeedRunnerEventKind, SeedRunnerStatus,
    ServerEventsConnectionEventKind, ServerEventsConnectionStatus, SystemBootstrapEventKind,
    SystemBootstrapStatus, TransitionAppRuntimeRequest, TransitionAppRuntimeResponse,
    TransitionContainerInterestBindingRequest, TransitionContainerInterestBindingResponse,
    TransitionDeviceResetGateRequest, TransitionDeviceResetGateResponse,
    TransitionProvisionedPullRequest, TransitionProvisionedPullResponse,
    TransitionReconciliationPassRequest, TransitionReconciliationPassResponse,
    TransitionRootBootstrapRequest, TransitionRootBootstrapResponse, TransitionSeedRunnerRequest,
    TransitionSeedRunnerResponse, TransitionServerEventsConnectionRequest,
    TransitionServerEventsConnectionResponse, TransitionSystemBootstrapRequest,
    TransitionSystemBootstrapResponse,
};

use crate::dispatch_bytes;

fn call_rpc<Req: tearleads_proto::Message, Resp: tearleads_proto::Message + Default>(
    method: &str,
    request: &Req,
) -> Resp {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let raw = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(raw.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Payload(bytes)) => Resp::decode(bytes.as_slice()).unwrap(),
        other => panic!("expected payload response for {method}, got {other:?}"),
    }
}

fn call_rpc_err<Req: tearleads_proto::Message>(method: &str, request: &Req) -> i32 {
    let envelope = RpcRequest {
        method: method.to_owned(),
        payload: request.encode_to_vec(),
    };
    let raw = dispatch_bytes(&envelope.encode_to_vec());
    let response = RpcResponse::decode(raw.as_slice()).unwrap();
    match &response.result {
        Some(rpc_response::Result::Error(err)) => err.code,
        other => panic!("expected error response for {method}, got {other:?}"),
    }
}

#[test]
fn resolves_known_host_profiles_and_rejects_unknown_variant() {
    let default_profile: ResolveAppHostProfileResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/ResolveAppHostProfile",
        &ResolveAppHostProfileRequest {
            variant: String::new(),
        },
    );
    assert_eq!(default_profile.variant_id, "app");
    assert!(!default_profile.default_split);
    assert_eq!(
        default_profile.pane_runtime_policy,
        i32::from(PaneRuntimePolicy::Shared)
    );
    assert_eq!(
        default_profile.preferred_navigation_mode,
        i32::from(PreferredNavigationMode::Routed)
    );
    assert!(default_profile.prompt_account_name);
    assert!(default_profile.auto_register_identity);

    let demo: ResolveAppHostProfileResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/ResolveAppHostProfile",
        &ResolveAppHostProfileRequest {
            variant: "demo".to_owned(),
        },
    );
    assert!(demo.default_split);
    assert!(demo.windows_maximized);
    assert!(demo.seed_peer_identities);
    assert_eq!(
        demo.pane_runtime_policy,
        i32::from(PaneRuntimePolicy::Isolated)
    );
    assert_eq!(
        demo.preferred_navigation_mode,
        i32::from(PreferredNavigationMode::Routed)
    );

    let screenshot: ResolveAppHostProfileResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/ResolveAppHostProfile",
        &ResolveAppHostProfileRequest {
            variant: "screenshot".to_owned(),
        },
    );
    assert!(screenshot.auto_generate_identity);
    assert!(!screenshot.auto_register_identity);

    let err = call_rpc_err(
        "tearleads.viewmodels.v1.RuntimeViewModelService/ResolveAppHostProfile",
        &ResolveAppHostProfileRequest {
            variant: "staging-typo".to_owned(),
        },
    );
    assert_eq!(err, i32::from(ErrorCode::InvalidArgument));
}

#[test]
fn bootstrap_and_reset_gate_machines_enforce_guards() {
    let reset: TransitionDeviceResetGateResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionDeviceResetGate",
        &TransitionDeviceResetGateRequest {
            status: DeviceResetGateStatus::Joining.into(),
            current_message: String::new(),
            event_kind: DeviceResetGateEventKind::PageLockHeld.into(),
            reset_requested: true,
            event_message: String::new(),
        },
    );
    assert_eq!(
        reset.status,
        i32::from(DeviceResetGateStatus::ResetElsewhere)
    );
    assert!(reset.changed);

    let root: TransitionRootBootstrapResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionRootBootstrap",
        &TransitionRootBootstrapRequest {
            status: RootBootstrapStatus::Running.into(),
            wanted: true,
            event_kind: RootBootstrapEventKind::Busy.into(),
            same_attempt: true,
        },
    );
    assert_eq!(root.status, i32::from(RootBootstrapStatus::WaitingBusy));

    let pull: TransitionProvisionedPullResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionProvisionedPull",
        &TransitionProvisionedPullRequest {
            status: ProvisionedPullStatus::Polling.into(),
            listings: 2,
            has_pull: false,
            ticks: 10,
            event_kind: ProvisionedPullEventKind::Tick.into(),
            same_sequence: true,
            same_pull: false,
            has_missing_slots: true,
            listed: false,
        },
    );
    assert_eq!(pull.status, i32::from(ProvisionedPullStatus::Abandoned));
    assert!(pull.use_event_missing_slots);

    let sys: TransitionSystemBootstrapResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionSystemBootstrap",
        &TransitionSystemBootstrapRequest {
            status: SystemBootstrapStatus::Running.into(),
            has_completed: false,
            has_attempt: false,
            busy_retry_pending: false,
            wake_pending: true,
            event_kind: SystemBootstrapEventKind::RunBusy.into(),
            same_run: true,
            input_missing: false,
        },
    );
    assert_eq!(sys.status, i32::from(SystemBootstrapStatus::Waiting));
    assert!(sys.has_attempt);
    assert!(sys.busy_retry_pending);
    assert!(sys.wake_pending);
}

fn system_bootstrap_step(
    status: SystemBootstrapStatus,
    event_kind: SystemBootstrapEventKind,
    same_run: bool,
) -> TransitionSystemBootstrapResponse {
    call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionSystemBootstrap",
        &TransitionSystemBootstrapRequest {
            status: status.into(),
            has_completed: true,
            has_attempt: false,
            busy_retry_pending: false,
            wake_pending: false,
            event_kind: event_kind.into(),
            same_run,
            input_missing: false,
        },
    )
}

#[test]
fn system_bootstrap_pauses_for_an_account_it_could_not_ask() {
    let awaiting = i32::from(SystemBootstrapStatus::AwaitingAccount);
    let unknown = system_bootstrap_step(
        SystemBootstrapStatus::Running,
        SystemBootstrapEventKind::RunAccountUnknown,
        true,
    );
    assert_eq!(unknown.status, awaiting);
    assert!(unknown.use_event_run && unknown.has_completed && unknown.changed);
    assert!(!unknown.has_attempt && !unknown.use_event_error);

    // A run that is no longer current cannot start the pause.
    let stale = system_bootstrap_step(
        SystemBootstrapStatus::Running,
        SystemBootstrapEventKind::RunAccountUnknown,
        false,
    );
    assert!(!stale.changed);

    let ended = system_bootstrap_step(
        SystemBootstrapStatus::AwaitingAccount,
        SystemBootstrapEventKind::AccountPauseEnded,
        true,
    );
    assert_eq!(ended.status, i32::from(SystemBootstrapStatus::Waiting));
    assert!(ended.changed && ended.has_completed && !ended.has_attempt);

    // Neither an earlier pause's timer nor a result of the run that paused
    // moves the state.
    for (event_kind, same_run) in [
        (SystemBootstrapEventKind::AccountPauseEnded, false),
        (SystemBootstrapEventKind::RunSucceeded, true),
        (SystemBootstrapEventKind::RunFailed, true),
        (SystemBootstrapEventKind::ContactsPersisted, true),
    ] {
        let kept =
            system_bootstrap_step(SystemBootstrapStatus::AwaitingAccount, event_kind, same_run);
        assert!(!kept.changed);
        assert_eq!(kept.status, awaiting);
    }

    let restarted = system_bootstrap_step(
        SystemBootstrapStatus::AwaitingAccount,
        SystemBootstrapEventKind::RunStarted,
        false,
    );
    assert_eq!(restarted.status, i32::from(SystemBootstrapStatus::Running));
    assert!(restarted.use_event_run && restarted.has_completed);

    let missing = system_bootstrap_step(
        SystemBootstrapStatus::AwaitingAccount,
        SystemBootstrapEventKind::InputMissing,
        false,
    );
    assert_eq!(missing.status, i32::from(SystemBootstrapStatus::Waiting));
}

#[test]
fn connection_binding_pass_and_seed_runner_round_trip_and_reject_unspecified() {
    let conn: TransitionServerEventsConnectionResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionServerEventsConnection",
        &TransitionServerEventsConnectionRequest {
            status: ServerEventsConnectionStatus::Backoff.into(),
            current_attempt: 2.0,
            current_opened_at_ms: 0.0,
            event_kind: ServerEventsConnectionEventKind::Retry.into(),
            event_attempt: 2.0,
            event_at_ms: 0.0,
        },
    );
    assert_eq!(
        conn.status,
        i32::from(ServerEventsConnectionStatus::RequestingTicket)
    );
    assert!((conn.attempt - 3.0).abs() < f64::EPSILON);

    let binding: TransitionContainerInterestBindingResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionContainerInterestBinding",
        &TransitionContainerInterestBindingRequest {
            status: ContainerInterestBindingStatus::AwaitingTree.into(),
            event_kind: ContainerInterestBindingEventKind::ScopeRetired.into(),
            same_scope: true,
            next_scope_differs: true,
            can_rebind: true,
            socket_open: true,
        },
    );
    assert_eq!(
        binding.effect,
        i32::from(ContainerInterestBindingEffect::Rebind)
    );
    assert!(binding.use_next_scope);

    let pass: TransitionReconciliationPassResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionReconciliationPass",
        &TransitionReconciliationPassRequest {
            status: ReconciliationPassStatus::Queued.into(),
            demanded: true,
            requires_sdk_barrier: true,
            current_iteration: 0.0,
            owes_read: false,
            use_sdk_barrier: false,
            event_kind: ReconciliationPassEventKind::IterationStarted.into(),
            event_demanded: false,
            event_requires_sdk_barrier: false,
            same_scope: true,
            event_iteration: 0.0,
            current_scope_exists: true,
        },
    );
    assert_eq!(pass.status, i32::from(ReconciliationPassStatus::Checking));
    assert!(pass.owes_read);
    assert!((pass.iteration - 1.0).abs() < f64::EPSILON);

    let seed: TransitionSeedRunnerResponse = call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionSeedRunner",
        &TransitionSeedRunnerRequest {
            status: SeedRunnerStatus::Running.into(),
            current_kind: SeedActionKind::Continuity.into(),
            current_run_id: 4.0,
            current_step: "seeding".to_owned(),
            current_completed: None,
            current_total: None,
            current_summary: String::new(),
            current_details: Vec::new(),
            current_error: String::new(),
            event_kind: SeedRunnerEventKind::IdentityChanged.into(),
            event_action_kind: SeedActionKind::Unspecified.into(),
            event_run_id: 0.0,
            event_step: String::new(),
            event_completed: None,
            event_total: None,
            event_summary: String::new(),
            event_details: Vec::new(),
            event_error: String::new(),
        },
    );
    assert_eq!(seed.status, i32::from(SeedRunnerStatus::Settling));
    assert!((seed.run_id - 4.0).abs() < f64::EPSILON);

    let err = call_rpc_err(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionDeviceResetGate",
        &TransitionDeviceResetGateRequest {
            status: DeviceResetGateStatus::Unspecified.into(),
            current_message: String::new(),
            event_kind: DeviceResetGateEventKind::ResetCompleted.into(),
            reset_requested: false,
            event_message: String::new(),
        },
    );
    assert_eq!(err, i32::from(ErrorCode::InvalidArgument));
}

fn call_app_runtime(req: TransitionAppRuntimeRequest) -> TransitionAppRuntimeResponse {
    call_rpc(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionAppRuntime",
        &req,
    )
}

#[test]
fn app_runtime_rpc_round_trips_boot_switch_and_lock() {
    let unlocked = call_app_runtime(TransitionAppRuntimeRequest {
        status: AppRuntimeStatus::Locked.into(),
        generation: 0,
        event_kind: AppRuntimeEventKind::Unlock.into(),
        event_generation: 0,
        has_identity: false,
    });
    assert_eq!(unlocked.status, i32::from(AppRuntimeStatus::Keyless));
    assert_eq!(unlocked.effect, i32::from(AppRuntimeEffect::None));

    let opening = call_app_runtime(TransitionAppRuntimeRequest {
        status: unlocked.status,
        generation: unlocked.generation,
        event_kind: AppRuntimeEventKind::IdentitySelected.into(),
        event_generation: 0,
        has_identity: true,
    });
    assert_eq!(opening.status, i32::from(AppRuntimeStatus::OpeningEngine));
    assert_eq!(opening.generation, 1);
    assert_eq!(opening.effect, i32::from(AppRuntimeEffect::OpenEngine));

    let switched = call_app_runtime(TransitionAppRuntimeRequest {
        status: opening.status,
        generation: opening.generation,
        event_kind: AppRuntimeEventKind::IdentitySwitched.into(),
        event_generation: 0,
        has_identity: true,
    });
    assert_eq!(switched.generation, 2);

    let stale = call_app_runtime(TransitionAppRuntimeRequest {
        status: switched.status,
        generation: switched.generation,
        event_kind: AppRuntimeEventKind::EngineOpened.into(),
        event_generation: 1,
        has_identity: true,
    });
    assert!(!stale.changed);

    let restoring = call_app_runtime(TransitionAppRuntimeRequest {
        status: switched.status,
        generation: switched.generation,
        event_kind: AppRuntimeEventKind::EngineOpened.into(),
        event_generation: 2,
        has_identity: true,
    });
    assert_eq!(
        restoring.status,
        i32::from(AppRuntimeStatus::RestoringSession)
    );
    assert_eq!(
        restoring.effect,
        i32::from(AppRuntimeEffect::RestoreSession)
    );

    let bootstrapping = call_app_runtime(TransitionAppRuntimeRequest {
        status: restoring.status,
        generation: restoring.generation,
        event_kind: AppRuntimeEventKind::SessionRestored.into(),
        event_generation: 2,
        has_identity: true,
    });
    assert_eq!(
        bootstrapping.status,
        i32::from(AppRuntimeStatus::Bootstrapping)
    );
    assert_eq!(
        bootstrapping.effect,
        i32::from(AppRuntimeEffect::BootstrapSystem)
    );

    let ready = call_app_runtime(TransitionAppRuntimeRequest {
        status: bootstrapping.status,
        generation: bootstrapping.generation,
        event_kind: AppRuntimeEventKind::BootstrapCompleted.into(),
        event_generation: 2,
        has_identity: true,
    });
    assert_eq!(ready.status, i32::from(AppRuntimeStatus::Ready));

    let locked = call_app_runtime(TransitionAppRuntimeRequest {
        status: ready.status,
        generation: ready.generation,
        event_kind: AppRuntimeEventKind::Lock.into(),
        event_generation: 0,
        has_identity: false,
    });
    assert_eq!(locked.status, i32::from(AppRuntimeStatus::Locked));
    assert_eq!(locked.generation, 3);
    assert_eq!(locked.effect, i32::from(AppRuntimeEffect::CloseEngine));
}

#[test]
fn app_runtime_rpc_handles_error_recovery_and_rejects_unspecified() {
    let failed = call_app_runtime(TransitionAppRuntimeRequest {
        status: AppRuntimeStatus::Bootstrapping.into(),
        generation: 4,
        event_kind: AppRuntimeEventKind::BootstrapFailed.into(),
        event_generation: 4,
        has_identity: true,
    });
    assert_eq!(failed.status, i32::from(AppRuntimeStatus::Error));
    assert_eq!(failed.effect, i32::from(AppRuntimeEffect::CloseEngine));
    assert!(failed.use_event_error);

    let retried = call_app_runtime(TransitionAppRuntimeRequest {
        status: failed.status,
        generation: failed.generation,
        event_kind: AppRuntimeEventKind::Retry.into(),
        event_generation: 0,
        has_identity: true,
    });
    assert_eq!(retried.status, i32::from(AppRuntimeStatus::OpeningEngine));
    assert_eq!(retried.generation, 5);
    assert_eq!(retried.effect, i32::from(AppRuntimeEffect::OpenEngine));

    let bad_status = call_rpc_err(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionAppRuntime",
        &TransitionAppRuntimeRequest {
            status: AppRuntimeStatus::Unspecified.into(),
            generation: 0,
            event_kind: AppRuntimeEventKind::Lock.into(),
            event_generation: 0,
            has_identity: false,
        },
    );
    assert_eq!(bad_status, i32::from(ErrorCode::InvalidArgument));

    let bad_event = call_rpc_err(
        "tearleads.viewmodels.v1.RuntimeViewModelService/TransitionAppRuntime",
        &TransitionAppRuntimeRequest {
            status: AppRuntimeStatus::Locked.into(),
            generation: 0,
            event_kind: AppRuntimeEventKind::Unspecified.into(),
            event_generation: 0,
            has_identity: false,
        },
    );
    assert_eq!(bad_event, i32::from(ErrorCode::InvalidArgument));
}
