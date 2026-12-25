//! Remote organization recipient admission (`verifyRosterRecipient`) and
//! personal-organization device-removal key-epoch rotation
//! (`flushPersonalOrgRotation`) parsers and executors.

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingRefusalKind;
use tearleads_engine::admin::http::AdminHttpClient;
use tearleads_engine::admin::key_look_schedule::{
    KeyLookStart, begin_key_look, record_finished_key_look,
};
use tearleads_engine::admin::personal_org_rotation::{
    PendingPersonalOrgRotationFlushOutcome, PersonalOrgRotationActor, PersonalOrgRotationEffects,
    flush_pending_personal_org_rotation,
};
use tearleads_engine::admin::roster_vouching::{
    RosterRecipientAdmission, VerifyRosterRecipientInput, verify_roster_vouched_recipient,
};
use tearleads_engine::admin::shared_org_rotation::{
    KeyLookState, SharedOrgRotationOutcome, rotate_stale_shared_org_groups,
};
use tearleads_engine::admin::shared_org_rotation_refusals::encode_key_refusals;
use tearleads_engine::auth::device_management::DeviceMutationActor;
use tearleads_engine::auth::enrolled_signer::EnrolledSigner;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::mutations::CallerUnwrapKeys;
use tearleads_engine::sync::principal_sync::PrincipalPolicySignerKey;
use tearleads_engine::sync::projections_wire::HeldProjectionCitations;
use tearleads_engine::sync::{OwnDeviceFault, SyncError};
use zeroize::Zeroizing;

#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::commands_remote_auth_parse::OwnedDeviceActor;
#[cfg(test)]
use crate::commands_remote_auth_parse::parse_device_actor;
use crate::commands_remote_org_group_keys::adopt_committed_groups;
use crate::commands_remote_org_identity::encode_user_identity_pin;
#[cfg(test)]
use crate::commands_remote_org_local::OrgWorkflowSpec;
#[cfg(test)]
use crate::commands_remote_org_parse::parse_policy_signers_array;
use crate::host_bridge::{EngineHostCallbacks, FixedClock, HostRng, HostStoragePort};
#[cfg(test)]
use crate::remote_tape::req_b64_bytes;
use crate::sync_effects::StepHttpPort;
use crate::sync_stored_device::DeviceChangeSigner;

pub(crate) struct VerifyRosterRecipientSpec {
    pub(crate) organization_id: String,
    pub(crate) user_id: String,
    pub(crate) members_group_id: Option<String>,
    pub(crate) members_state_hash: Option<String>,
    pub(crate) signers: Vec<PrincipalPolicySignerKey>,
}

pub(crate) struct FlushPersonalOrgRotationSpec {
    pub(crate) organization_id: String,
    pub(crate) user_id: String,
    pub(crate) root_signing_public_key: Vec<u8>,
    pub(crate) root_recovery_public_key: Vec<u8>,
    pub(crate) actor: OwnedDeviceActor,
    pub(crate) explicit_current_key_epoch: Option<u64>,
    pub(crate) include_all_members: bool,
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_verify_roster_recipient_spec(
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let signers = match params.get("signers") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => parse_policy_signers_array(arr)?,
        Some(_) => {
            return Err(crate::cmd_errors::err_msg(
                "invalid_params",
                "'signers' must be an array",
            ));
        }
    };
    Ok(OrgWorkflowSpec::VerifyRosterRecipient(Box::new(
        VerifyRosterRecipientSpec {
            organization_id: req_str(params, "organizationId")?.to_owned(),
            user_id: req_str(params, "userId")?.to_owned(),
            members_group_id: opt_str(params, "membersGroupId")?.map(str::to_owned),
            members_state_hash: opt_str(params, "membersStateHash")?.map(str::to_owned),
            signers,
        },
    )))
}

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_flush_personal_org_rotation_spec(
    params: &Value,
) -> Result<OrgWorkflowSpec, (&'static str, String)> {
    let actor = if params.get("actor").is_some_and(|v| !v.is_null()) {
        parse_device_actor(params)?
    } else {
        OwnedDeviceActor::EnrolledDevice
    };
    let explicit_current_key_epoch = match params.get("currentKeyEpoch") {
        None | Some(Value::Null) => None,
        Some(val) => {
            let epoch = val.as_u64().filter(|&n| n >= 1).ok_or_else(|| {
                crate::cmd_errors::err_msg(
                    "invalid_params",
                    "'currentKeyEpoch' must be an integer >= 1",
                )
            })?;
            Some(epoch)
        }
    };
    let include_all_members = crate::commands::opt_bool(params, "includeAllMembers", false)?;
    Ok(OrgWorkflowSpec::FlushPersonalOrgRotation(Box::new(
        FlushPersonalOrgRotationSpec {
            organization_id: req_str(params, "organizationId")?.to_owned(),
            user_id: req_str(params, "userId")?.to_owned(),
            root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
            root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
            actor,
            explicit_current_key_epoch,
            include_all_members,
        },
    )))
}

fn keying_refusal_code(err: &SyncError) -> &'static str {
    match err {
        SyncError::Keying(refusal) => match refusal.kind {
            KeyingRefusalKind::Verification(c) => c.as_str(),
            KeyingRefusalKind::PrincipalPolicyValidation(c) => c.as_str(),
            KeyingRefusalKind::Error => "keying_error",
        },
        _ => "crypto_verification_failed",
    }
}

#[inline(never)]
pub(crate) fn exec_verify_roster_recipient<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    spec: &VerifyRosterRecipientSpec,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let input = VerifyRosterRecipientInput {
        organization_id: &spec.organization_id,
        user_id: &spec.user_id,
        members_group_id: spec.members_group_id.as_deref(),
        members_state_hash: spec.members_state_hash.as_deref(),
        signers: &spec.signers,
        operation: "container.share.roster_vouch",
        now_iso,
    };
    match verify_roster_vouched_recipient(storage, client, &input) {
        Ok(RosterRecipientAdmission::Verified { pin }) => Ok((
            tearleads_engine::json_obj! {
                "status": "verified",
                "pin": encode_user_identity_pin(&pin, false),
            },
            Vec::new(),
        )),
        Ok(RosterRecipientAdmission::RosterVouched { pin, members_head }) => Ok((
            tearleads_engine::json_obj! {
                "status": "roster_vouched",
                "pin": encode_user_identity_pin(&pin, false),
                "membersHead": members_head.to_json(),
            },
            vec!["contacts", "org-manager"],
        )),
        Ok(RosterRecipientAdmission::Unvouched) => Ok((
            tearleads_engine::json_obj! { "status": "unvouched" },
            Vec::new(),
        )),
        Err(err) => Err(err),
    }
}

/// The answer to a change for somebody for whom nobody vouches, or whose keys were refused.
/// Nothing is sent then. The workflow succeeds, so that the incident of a refusal is kept,
/// which names `operation`.
///
/// # Errors
/// Returns [`SyncError`] if the members of the organization could not be read.
pub(crate) fn refuse_unless_vouched_for<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    (organization_id, user_id): (&str, &str),
    operation: &str,
    now_iso: &str,
) -> Result<Option<(Value, Vec<&'static str>)>, SyncError> {
    let person = VerifyRosterRecipientInput {
        organization_id,
        user_id,
        members_group_id: None,
        members_state_hash: None,
        signers: &[],
        operation,
        now_iso,
    };
    match verify_roster_vouched_recipient(storage, client, &person) {
        Ok(RosterRecipientAdmission::Unvouched) => {
            let unvouched = tearleads_engine::json_obj! { "status": "unvouched" };
            Ok(Some((unvouched, Vec::new())))
        }
        Ok(_) => Ok(None),
        Err(err) => encode_roster_refusal(&err).map(Some).ok_or(err),
    }
}

/// Reports a recipient whose vouching failed verification. The check succeeds
/// with that answer, so the security incident it recorded is kept.
pub(crate) fn encode_roster_refusal(err: &SyncError) -> Option<(Value, Vec<&'static str>)> {
    matches!(err, SyncError::Keying(_) | SyncError::Crypto(_)).then(|| {
        (
            tearleads_engine::json_obj! {
                "status": "refused",
                "code": keying_refusal_code(err),
                "error": err.to_string(),
            },
            vec!["system-monitor"],
        )
    })
}

fn rotation_actor<'a>(
    spec: &'a FlushPersonalOrgRotationSpec,
    signer: &'a ResolvedRotationSigner,
) -> PersonalOrgRotationActor<'a> {
    PersonalOrgRotationActor {
        user_id: &spec.user_id,
        root_signing_public_key: &spec.root_signing_public_key,
        root_recovery_public_key: &spec.root_recovery_public_key,
        signer_device_id: &signer.signer_device_id,
        device_id: signer.device_id.as_deref(),
        signer_signing_public_key: &signer.signing_public_key,
        signer_signing_secret_key: &signer.signing_secret_key,
        user_secret_keys_by_fingerprint: signer.user_secret_keys_by_fingerprint.clone(),
    }
}

struct ResolvedRotationSigner {
    signer_device_id: String,
    device_id: Option<String>,
    signing_public_key: Vec<u8>,
    signing_secret_key: Zeroizing<Vec<u8>>,
    user_secret_keys_by_fingerprint: StringMap<Zeroizing<Vec<u8>>>,
}

fn collect_rotation_signer<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    api_origin: &str,
    spec: &FlushPersonalOrgRotationSpec,
    executor: Option<&DefaultSyncLaneExecutor>,
) -> Result<ResolvedRotationSigner, SyncError> {
    let mut user_keys = executor
        .map(|exec| exec.caller_keys().user_secret_keys_by_fingerprint.clone())
        .unwrap_or_default();
    match DeviceChangeSigner::pick(storage, api_origin, &spec.user_id, &spec.actor)? {
        // The limits that leave a device change to the root key do not apply here.
        DeviceChangeSigner::Enrolled(device, _) => {
            let signer = EnrolledSigner::from_enrollment(&device.0)?;
            user_keys.extend(signer.user_secret_keys_by_fingerprint);
            Ok(ResolvedRotationSigner {
                signer_device_id: signer.signer_name,
                device_id: Some(signer.device_id),
                signing_public_key: signer.signing_public_key,
                signing_secret_key: signer.signing_secret_key,
                user_secret_keys_by_fingerprint: user_keys,
            })
        }
        DeviceChangeSigner::Offered(DeviceMutationActor::Root(root)) => {
            Ok(ResolvedRotationSigner {
                signer_device_id: "root".to_owned(),
                device_id: None,
                signing_public_key: root.signing_public_key.clone(),
                signing_secret_key: root.signing_secret_key.clone(),
                user_secret_keys_by_fingerprint: user_keys,
            })
        }
        DeviceChangeSigner::Offered(DeviceMutationActor::Device { .. }) => {
            Err(OwnDeviceFault::NotEnrolled.into())
        }
    }
}

fn apply_rotation_effects<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    mut executor: Option<&mut DefaultSyncLaneExecutor>,
    organization_id: &str,
    user_keys: &StringMap<Zeroizing<Vec<u8>>>,
    effects: &PersonalOrgRotationEffects,
    now_iso: &str,
) {
    let keys = CallerUnwrapKeys {
        user_secret_keys_by_fingerprint: user_keys.clone(),
        group_secret_keys_by_epoch_id: StringMap::new(),
    };
    for (req, resp) in &effects.committed_requests {
        adopt_committed_groups(
            storage,
            executor.as_deref_mut(),
            &keys,
            organization_id,
            req,
            resp,
            now_iso,
        );
    }
    if let Some(exec) = executor {
        for (ep, kek) in &effects.new_keks {
            let _ = exec
                .known_container_keks_mut()
                .insert(ep.clone(), kek.clone());
        }
        if !effects.evicted_container_ids.is_empty() {
            exec.evict_container_projections(&effects.evicted_container_ids);
        }
    }
}

fn rotation_answer(status: &str, rotated: &[String], refusals: Option<Vec<Value>>) -> Value {
    let mut answer = tearleads_engine::json_obj! { "rotatedGroupIds": rotated, "status": status };
    if let (Some(fields), Some(refusals)) = (answer.as_object_mut(), refusals) {
        let _ = fields.insert("refusals".to_owned(), Value::Array(refusals));
    }
    answer
}

/// `idle` means that no look was due, at no request. `continue` asks for another
/// run. `refused` is an answer and not an error, so that the security incidents
/// it recorded are kept. `refusals` names the groups and folders that keep their keys.
/// `rotated` can stand alone for folders that are shared with a user by name.
pub(crate) fn encode_shared_rotation(
    outcome: &SharedOrgRotationOutcome,
) -> (Value, Vec<&'static str>) {
    let rotated = &outcome.rotated_group_ids;
    let has_new_keys = !rotated.is_empty() || !outcome.renewed_folder_ids.is_empty();
    let (status, refusals) = match &outcome.state {
        KeyLookState::Unfinished => ("continue", None),
        KeyLookState::Finished if !has_new_keys => ("none", None),
        KeyLookState::Finished => ("rotated", None),
        KeyLookState::Refused(refusals) => ("refused", Some(encode_key_refusals(refusals))),
    };
    let data = rotation_answer(status, rotated, refusals);
    let mut slices = Vec::new();
    if has_new_keys || outcome.effects.settled_change {
        slices.extend(["org-manager", "explorer"]);
    }
    if has_new_keys || outcome.refused_now {
        slices.push("system-monitor");
    }
    (data, slices)
}

/// Looks at a shared organization if a look is due, and rotates what it finds.
#[allow(clippy::too_many_arguments)]
fn exec_shared_rotation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &FlushPersonalOrgRotationSpec,
    now_ms: u64,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let api_origin = client.as_sync_client().api_origin().to_owned();
    let now_epoch_ms = i64::try_from(now_ms).unwrap_or(i64::MAX);
    let session = executor
        .ok_or_else(|| SyncError::protocol("a shared rotation needs a signed-in session"))?;
    let start = begin_key_look(
        storage,
        session,
        &api_origin,
        &spec.organization_id,
        &spec.user_id,
        now_epoch_ms,
    )?;
    let facts = match start {
        KeyLookStart::Due(facts) => facts,
        KeyLookStart::NotDue { refusals } => {
            let idle = rotation_answer("idle", &[], Some(refusals));
            return Ok((idle, Vec::new()));
        }
    };
    // Only now, because it derives the user's keys.
    let signer = collect_rotation_signer(storage, &api_origin, spec, Some(&*session))?;
    session.evict_stale_key_look_chains(&facts.reasons);
    let look = session.unfinished_key_look_mut();
    let outcome = rotate_stale_shared_org_groups(
        storage,
        client,
        &PureRustBulkCrypto,
        rng,
        held,
        look,
        &rotation_actor(spec, &signer),
        &spec.organization_id,
        now_ms,
        now_iso,
    )?;
    apply_rotation_effects(
        storage,
        Some(&mut *session),
        &spec.organization_id,
        &signer.user_secret_keys_by_fingerprint,
        &outcome.effects,
        now_iso,
    );
    record_finished_key_look(
        storage,
        session,
        &api_origin,
        &spec.organization_id,
        &spec.user_id,
        facts,
        &outcome.state,
        now_epoch_ms,
    )?;
    Ok(encode_shared_rotation(&outcome))
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn exec_flush_personal_org_rotation<H: EngineHostCallbacks>(
    storage: &mut HostStoragePort<'_, H>,
    client: &mut AdminHttpClient<'_, StepHttpPort, FixedClock>,
    rng: &mut HostRng<'_, H>,
    held: &mut HeldProjectionCitations,
    executor: Option<&mut DefaultSyncLaneExecutor>,
    spec: &FlushPersonalOrgRotationSpec,
    now_ms: u64,
    now_iso: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    if spec.include_all_members {
        return exec_shared_rotation(storage, client, rng, held, executor, spec, now_ms, now_iso);
    }
    let api_origin = client.as_sync_client().api_origin().to_owned();
    let signer = collect_rotation_signer(storage, &api_origin, spec, executor.as_deref())?;
    let outcome = flush_pending_personal_org_rotation(
        storage,
        client,
        &PureRustBulkCrypto,
        rng,
        held,
        &rotation_actor(spec, &signer),
        &spec.organization_id,
        spec.explicit_current_key_epoch,
        now_ms,
        now_iso,
    )?;
    match outcome {
        PendingPersonalOrgRotationFlushOutcome::None => Ok((
            tearleads_engine::json_obj! {
                "status": "none",
                "rotatedAdmins": false,
                "rotatedMembers": false,
            },
            Vec::new(),
        )),
        PendingPersonalOrgRotationFlushOutcome::Rotated {
            rotated_admins,
            rotated_members,
            effects,
        } => {
            apply_rotation_effects(
                storage,
                executor,
                &spec.organization_id,
                &signer.user_secret_keys_by_fingerprint,
                &effects,
                now_iso,
            );
            Ok((
                tearleads_engine::json_obj! {
                    "status": "rotated",
                    "rotatedAdmins": rotated_admins,
                    "rotatedMembers": rotated_members,
                },
                vec!["org-manager", "explorer", "system-monitor"],
            ))
        }
    }
}
