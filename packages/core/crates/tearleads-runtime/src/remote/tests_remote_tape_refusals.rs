//! What a remote workflow remembers of the error that it ends with. Whatever the run wrote is
//! taken back, so an incident has to be written after that.
#![allow(clippy::unwrap_used)]

use tearleads_client::repos::RepoError;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use tearleads_engine::sync::step_projection_checkpoints::keying_incident_code;

use super::*;
use crate::auth::tests_remote_auth_ops::setup_sync;
use crate::org::commands_remote_org_local::OrgWorkflowSpec;
use crate::sync::intents::sync_intent_eligible::record_intent_keying_incident;
use crate::sync::intents::sync_intent_lanes::ReplayWorkItem;
use crate::sync::sync_step_lanes::push_refusal_effect;
use crate::test_host::NativeCallbackHost;

const ORG: &str = "11111111-1111-4111-8111-111111111111";
const TEAM: &str = "22222222-2222-4222-8222-222222222222";

fn false_group() -> SyncError {
    SyncError::Repo(RepoError::false_group_policy(
        ORG.to_owned(),
        TEAM.to_owned(),
    ))
}

/// The error that is kept of a run that ends with `err`.
fn kept_of(
    storage: &mut HostStoragePort<'_, NativeCallbackHost>,
    err: SyncError,
) -> Option<SyncError> {
    let (mut precommit, mut kept) = (None, None);
    let ended = finish_tape_phase(
        storage,
        "https://api.tearleads.test",
        &listing(),
        &[],
        TapePhase::Replaying { cursor: 0 },
        Err(err),
        &mut precommit,
        &mut kept,
    );
    assert!(matches!(
        ended,
        RemoteStepOutcome::Finished { ok: false, .. }
    ));
    kept
}

fn listing() -> RemoteTapeSpec {
    RemoteTapeSpec::OrgWorkflow(Box::new(OrgWorkflowSpec::ListUserOrganizations))
}

#[test]
fn whatever_is_an_incident_outlives_the_run_that_found_it() {
    let (host, _state) = setup_sync(true);
    let storage = &mut HostStoragePort::new(&host);
    let forked = KeyingRefusal::verification(KeyingVerificationCode::Equivocation, "forked");
    for (err, code) in [
        (false_group(), "unauthorized"),
        (SyncError::Keying(forked), "equivocation"),
    ] {
        let kept = kept_of(storage, err).unwrap();
        assert_eq!(keying_incident_code(&kept), Some(code));
    }
    assert!(kept_of(storage, SyncError::protocol("not what was asked for")).is_none());

    // A false group has its own incident, whatever was being done with it.
    record_workflow_keying_incident(storage, "origin", &listing(), &false_group(), "now");
    let incidents = list_security_incidents(storage, 10).unwrap();
    let about = Vec::from_iter(incidents.iter().map(|it| it.object_id.as_deref()));
    assert_eq!(about, [Some(TEAM)]);
}

/// Sharing with a person and with a group are recorded alike.
#[test]
fn an_incident_says_what_was_being_done() {
    use crate::remote::remote_operations::{ContainerOperation, OrgOperation, incident_operation};
    for (operation, recorded) in [
        (
            ContainerOperation::Share.wire_name(),
            "principal.grant.create",
        ),
        (OrgOperation::SetGrant.wire_name(), "principal.grant.create"),
        (
            ContainerOperation::Revoke.wire_name(),
            "principal.grant.revoke",
        ),
        (
            OrgOperation::RevokeGrant.wire_name(),
            "principal.grant.revoke",
        ),
        (OrgOperation::CreateGroup.wire_name(), "createGroup"),
    ] {
        assert_eq!(incident_operation(operation), recorded);
    }
}

/// Nothing that background sync does today ends with a false group. If something does, it is
/// recorded and shown like every other forgery.
#[test]
fn background_sync_records_a_false_group_and_tells_the_page() {
    let (host, _state) = setup_sync(true);
    let storage = &mut HostStoragePort::new(&host);
    let work = ReplayWorkItem::CreateLocalDocument {
        local_id: "loc-note".to_owned(),
        container_id: "ctr-notes".to_owned(),
        frozen_seed: None,
    };
    record_intent_keying_incident(storage, "origin", &work, &false_group(), "now");
    let incidents = list_security_incidents(storage, 10).unwrap();
    let [incident] = incidents.as_slice() else {
        panic!("{incidents:?}");
    };
    assert_eq!(incident.operation, "group.accepted");
    assert_eq!(incident.object_id.as_deref(), Some(TEAM));

    let mut effects = Vec::new();
    push_refusal_effect(&false_group(), &mut effects);
    assert_eq!(effects.len(), 1);
    push_refusal_effect(&SyncError::protocol("not JSON"), &mut effects);
    assert_eq!(effects.len(), 1);
}
