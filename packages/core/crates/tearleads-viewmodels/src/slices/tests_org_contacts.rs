use super::org_contacts::{
    OrgRosterNamesEvent, OrgRosterNamesState, RosterBindingsSource, RosterHydrationEvent,
    RosterHydrationState, SelfContactEvent, SelfContactStatus,
    transition_organization_roster_names, transition_roster_profile_hydration,
    transition_self_contact_identity,
};

#[test]
fn self_contact_identity_transitions() {
    assert_eq!(
        transition_self_contact_identity(SelfContactStatus::Ready, SelfContactEvent::Absent),
        (SelfContactStatus::Absent, false, true)
    );
    assert_eq!(
        transition_self_contact_identity(
            SelfContactStatus::Ready,
            SelfContactEvent::Started {
                same_source: true,
                preserve: true,
            },
        ),
        (SelfContactStatus::Refreshing, true, true)
    );
    assert_eq!(
        transition_self_contact_identity(
            SelfContactStatus::Ready,
            SelfContactEvent::Started {
                same_source: false,
                preserve: true,
            },
        ),
        (SelfContactStatus::Pending, false, true)
    );
    assert_eq!(
        transition_self_contact_identity(
            SelfContactStatus::Refreshing,
            SelfContactEvent::Resolved { same_request: true },
        ),
        (SelfContactStatus::Ready, false, true)
    );
    assert_eq!(
        transition_self_contact_identity(
            SelfContactStatus::Pending,
            SelfContactEvent::Resolved {
                same_request: false,
            },
        ),
        (SelfContactStatus::Pending, false, false)
    );
    assert_eq!(
        transition_self_contact_identity(
            SelfContactStatus::Pending,
            SelfContactEvent::Failed { same_request: true },
        ),
        (SelfContactStatus::Failed, false, true)
    );
    assert_eq!(
        transition_self_contact_identity(
            SelfContactStatus::Absent,
            SelfContactEvent::Failed { same_request: true },
        ),
        (SelfContactStatus::Absent, false, false)
    );
}

#[test]
fn organization_roster_names_scope_load_and_failure_transitions() {
    let (loading_a, _, changed) = transition_organization_roster_names(
        OrgRosterNamesState::Inactive,
        OrgRosterNamesEvent::ScopeChanged {
            scope_key: Some("a".to_owned()),
        },
    );
    assert!(changed);
    let (ready_a, use_payload, changed) = transition_organization_roster_names(
        loading_a.clone(),
        OrgRosterNamesEvent::Loaded {
            scope_key: "a".to_owned(),
            has_directory: true,
        },
    );
    assert!(changed && use_payload);
    assert!(
        !transition_organization_roster_names(
            ready_a.clone(),
            OrgRosterNamesEvent::ScopeChanged {
                scope_key: Some("a".to_owned()),
            },
        )
        .2
    );
    assert_eq!(
        transition_organization_roster_names(
            ready_a.clone(),
            OrgRosterNamesEvent::ScopeChanged { scope_key: None },
        )
        .0,
        OrgRosterNamesState::Inactive
    );
    assert!(
        !transition_organization_roster_names(
            loading_a.clone(),
            OrgRosterNamesEvent::Loaded {
                scope_key: "other".to_owned(),
                has_directory: true,
            },
        )
        .2
    );
    assert_eq!(
        transition_organization_roster_names(
            ready_a.clone(),
            OrgRosterNamesEvent::Loaded {
                scope_key: "a".to_owned(),
                has_directory: false,
            },
        ),
        (loading_a.clone(), false, true)
    );
    let (failed_a, _, changed) = transition_organization_roster_names(
        loading_a,
        OrgRosterNamesEvent::Failed {
            scope_key: "a".to_owned(),
        },
    );
    assert!(changed);
    assert!(
        !transition_organization_roster_names(
            ready_a.clone(),
            OrgRosterNamesEvent::Failed {
                scope_key: "a".to_owned(),
            },
        )
        .2
    );
    assert_eq!(
        transition_organization_roster_names(
            failed_a,
            OrgRosterNamesEvent::Loaded {
                scope_key: "a".to_owned(),
                has_directory: true,
            },
        ),
        (ready_a, true, true)
    );
}

#[test]
fn roster_profile_hydration_lifecycle_and_disabled_guards() {
    assert!(
        !transition_roster_profile_hydration(
            RosterHydrationState::Disabled,
            RosterHydrationEvent::ProfilesMissing { has_bindings: true },
        )
        .2
    );
    assert!(
        !transition_roster_profile_hydration(
            RosterHydrationState::Idle,
            RosterHydrationEvent::ProfilesMissing {
                has_bindings: false,
            },
        )
        .2
    );
    let (running, src, changed) = transition_roster_profile_hydration(
        RosterHydrationState::Idle,
        RosterHydrationEvent::ProfilesMissing { has_bindings: true },
    );
    assert!(changed && src == RosterBindingsSource::UseEvent);
    let (done, src, changed) =
        transition_roster_profile_hydration(running, RosterHydrationEvent::Finished);
    assert!(changed && src == RosterBindingsSource::None && done == RosterHydrationState::Done);
    for ev in [
        RosterHydrationEvent::ProfilesMissing { has_bindings: true },
        RosterHydrationEvent::ContainersChanged,
        RosterHydrationEvent::ContainerMissing,
        RosterHydrationEvent::BusyPauseEnded,
    ] {
        assert!(!transition_roster_profile_hydration(done, ev).2);
    }
}

#[test]
fn roster_profile_hydration_container_wait_and_busy_pause() {
    let running = RosterHydrationState::Running {
        attempt: 0.0,
        containers_changed: false,
    };
    let (awaiting, src, changed) =
        transition_roster_profile_hydration(running, RosterHydrationEvent::ContainerMissing);
    assert!(
        changed
            && src == RosterBindingsSource::KeepState
            && awaiting == RosterHydrationState::AwaitingContainer
    );
    let (updated, src, changed) = transition_roster_profile_hydration(
        awaiting,
        RosterHydrationEvent::ProfilesMissing { has_bindings: true },
    );
    assert!(
        changed
            && src == RosterBindingsSource::UseEvent
            && updated == RosterHydrationState::AwaitingContainer
    );
    assert_eq!(
        transition_roster_profile_hydration(updated, RosterHydrationEvent::ContainersChanged),
        (running, RosterBindingsSource::KeepState, true)
    );

    let (dirty, _, _) =
        transition_roster_profile_hydration(running, RosterHydrationEvent::ContainersChanged);
    assert_eq!(
        transition_roster_profile_hydration(dirty, RosterHydrationEvent::ContainerMissing),
        (
            RosterHydrationState::Running {
                attempt: 1.0,
                containers_changed: false,
            },
            RosterBindingsSource::KeepState,
            true,
        )
    );

    let (busy, src, changed) =
        transition_roster_profile_hydration(running, RosterHydrationEvent::Busy);
    assert!(
        changed
            && src == RosterBindingsSource::UseEvent
            && busy == RosterHydrationState::WaitingBusy { attempt: 0.0 }
    );
    for ev in [
        RosterHydrationEvent::ProfilesMissing { has_bindings: true },
        RosterHydrationEvent::ContainersChanged,
        RosterHydrationEvent::Finished,
        RosterHydrationEvent::ContainerMissing,
    ] {
        assert!(!transition_roster_profile_hydration(busy, ev).2);
    }
    assert_eq!(
        transition_roster_profile_hydration(busy, RosterHydrationEvent::BusyPauseEnded),
        (
            RosterHydrationState::Running {
                attempt: 1.0,
                containers_changed: false,
            },
            RosterBindingsSource::KeepState,
            true,
        )
    );
}
