//! `remoteAuthWorkflow` handlers & parsers for multi-device pairing initiator
//! (`startDevicePairing`, `pollDevicePairingStatus`, `cancelDevicePairing`,
//! `finishDevicePairing`) and approver (`inspectDevicePairing`,
//! `approveDevicePairing`).

use serde_json::Value;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::auth::device_pairing::{
    DevicePairingPollOutcome, InitiatorPairingSession, InitiatorPairingState,
    approve_device_pairing, cancel_device_pairing, finish_device_pairing, inspect_device_pairing,
    poll_device_pairing, require_stored_device_unknown, start_device_pairing,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::{SyncError, hex_lower};
#[cfg(test)]
use zeroize::Zeroizing;

use crate::auth::commands_remote_auth::AuthExecCtx;
#[cfg(test)]
use crate::auth::commands_remote_auth_login::parse_optional_two_factor;
use crate::auth::commands_remote_auth_login::{
    AuthRuntimeScratch, AuthSessionTransition, build_auth_options,
};
use crate::auth::commands_remote_auth_pairing_handoff::encode_approved_pairing_handoff;
#[cfg(test)]
use crate::auth::commands_remote_auth_pairing_handoff::parse_optional_pairing_handoff;
use crate::auth::commands_remote_auth_parse::{AuthWorkflowSpec, OwnedDeviceActor};
#[cfg(test)]
use crate::auth::commands_remote_auth_parse::{parse_descriptor, parse_device_actor};
#[cfg(test)]
use crate::commands::{opt_str, req_str};
use crate::host_bridge::EngineHostCallbacks;
#[cfg(test)]
use crate::remote::remote_tape::{opt_bool_tri, req_b64_bytes};
use crate::sync::sync_stored_device::DeviceChangeSigner;

#[cfg(test)]
#[inline(never)]
pub(crate) fn parse_pairing_spec(
    op: &str,
    params: &Value,
) -> Result<AuthWorkflowSpec, (&'static str, String)> {
    match op {
        "startDevicePairing" => Ok(AuthWorkflowSpec::StartDevicePairing {
            descriptor: parse_descriptor(params, "descriptor")?.map(Box::new),
            user_id: opt_str(params, "userId")?.map(str::to_owned),
        }),
        "pollDevicePairingStatus" => Ok(AuthWorkflowSpec::PollDevicePairingStatus {
            pairing_id: req_str(params, "pairingId")?.to_owned(),
        }),
        "cancelDevicePairing" => Ok(AuthWorkflowSpec::CancelDevicePairing {
            pairing_id: req_str(params, "pairingId")?.to_owned(),
        }),
        "exportPairingSession" => Ok(AuthWorkflowSpec::ExportPairingSession {
            pairing_id: req_str(params, "pairingId")?.to_owned(),
        }),
        "finishDevicePairing" => {
            let pairing_id = req_str(params, "pairingId")?.to_owned();
            let handoff = parse_optional_pairing_handoff(params, &pairing_id)?.map(Box::new);
            Ok(AuthWorkflowSpec::FinishDevicePairing(Box::new(
                crate::auth::commands_remote_auth_parse::FinishDevicePairingSpec {
                    pairing_id,
                    handoff,
                    two_factor: parse_optional_two_factor(params)?,
                    two_factor_device_token: opt_str(params, "twoFactorDeviceToken")?
                        .map(|s| Zeroizing::new(s.to_owned())),
                    install_session: opt_bool_tri(params, "installSession")?,
                },
            )))
        }
        "inspectDevicePairing" => Ok(AuthWorkflowSpec::InspectDevicePairing {
            pairing_token: Zeroizing::new(req_str(params, "pairingToken")?.to_owned()),
        }),
        "approveDevicePairing" => Ok(AuthWorkflowSpec::ApproveDevicePairing(Box::new(
            crate::auth::commands_remote_auth_parse::ApproveDevicePairingSpec {
                pairing_id: req_str(params, "pairingId")?.to_owned(),
                user_id: req_str(params, "userId")?.to_owned(),
                root_signing_public_key: req_b64_bytes(params, "rootSigningPublicKeyBase64")?,
                root_recovery_public_key: req_b64_bytes(params, "rootRecoveryPublicKeyBase64")?,
                actor: parse_device_actor(params)?,
                label: opt_str(params, "label")?.map(str::to_owned),
            },
        ))),
        other => Err((
            "invalid_params",
            format!("unknown device pairing operation '{other}'"),
        )),
    }
}

impl AuthWorkflowSpec {
    /// Gives a workflow that finishes a pairing its own copy of it. An export is
    /// local and never waits, so it may take the live one away between two steps.
    pub(crate) fn keep_pairing(&mut self, live: &StringMap<InitiatorPairingSession>) {
        if let Self::FinishDevicePairing(finish) = self
            && finish.handoff.is_none()
        {
            finish.handoff = live.get(&finish.pairing_id).cloned().map(Box::new);
        }
    }
}

#[inline(never)]
pub(crate) fn execute_device_pairing<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    spec: &AuthWorkflowSpec,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let api_origin = ctx.client.api_origin().to_owned();
    match spec {
        AuthWorkflowSpec::StartDevicePairing {
            descriptor,
            user_id,
        } => {
            if let Some(user_id) = user_id {
                let http = ctx.client.http_mut();
                require_stored_device_unknown(ctx.storage, http, &api_origin, user_id)?;
            }
            exec_start_pairing(&api_origin, ctx, scratch, descriptor.as_deref())
        }
        AuthWorkflowSpec::PollDevicePairingStatus { pairing_id } => {
            exec_poll_pairing(&api_origin, ctx, scratch, pairing_id)
        }
        AuthWorkflowSpec::CancelDevicePairing { pairing_id } => {
            exec_cancel_pairing(&api_origin, ctx, scratch, pairing_id)
        }
        AuthWorkflowSpec::ExportPairingSession { pairing_id } => {
            exec_export_pairing(scratch, pairing_id)
        }
        AuthWorkflowSpec::FinishDevicePairing(finish) => exec_finish_pairing(
            ctx,
            scratch,
            &finish.pairing_id,
            finish.handoff.as_deref(),
            finish.two_factor.as_ref(),
            finish
                .two_factor_device_token
                .as_deref()
                .map(String::as_str),
            finish.install_session,
        ),
        AuthWorkflowSpec::InspectDevicePairing { pairing_token } => {
            exec_inspect_pairing(ctx, scratch, pairing_token.as_str())
        }
        AuthWorkflowSpec::ApproveDevicePairing(approve) => exec_approve_pairing(
            &api_origin,
            ctx,
            scratch,
            &approve.pairing_id,
            &approve.user_id,
            &approve.root_signing_public_key,
            &approve.root_recovery_public_key,
            &approve.actor,
            approve.label.as_deref(),
        ),
        _ => Err(SyncError::Protocol(
            "unexpected auth workflow variant in device pairing handler".to_owned(),
        )),
    }
}

#[inline(never)]
fn exec_start_pairing<H: EngineHostCallbacks>(
    api_origin: &str,
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    descriptor: Option<&tearleads_engine::auth::device_keys::UserDeviceDescriptor>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let session = start_device_pairing(
        api_origin,
        ctx.client.http_mut(),
        &PureRustBulkCrypto,
        ctx.rng,
        descriptor,
    )?;
    let resp = tearleads_engine::json_obj! {
        "pairingId": &session.pairing_id,
        "deviceId": &session.device_keys.device_id,
        "commitmentHex": &session.commitment_hex,
        "pairingToken": session.token.as_str(),
        "sasCode": &session.sas_code,
        "expiresAt": &session.expires_at,
    };
    scratch
        .initiator_pairings
        .insert(session.pairing_id.clone(), session);
    Ok((resp, Vec::new()))
}

#[inline(never)]
fn missing_initiator_pairing(pairing_id: &str) -> SyncError {
    SyncError::Protocol(format!(
        "no active initiator pairing session '{pairing_id}'"
    ))
}

#[inline(never)]
fn require_initiator_pairing_mut<'a>(
    scratch: &'a mut AuthRuntimeScratch,
    pairing_id: &str,
) -> Result<&'a mut InitiatorPairingSession, SyncError> {
    scratch
        .initiator_pairings
        .get_mut(pairing_id)
        .ok_or_else(|| missing_initiator_pairing(pairing_id))
}

#[inline(never)]
fn exec_poll_pairing<H: EngineHostCallbacks>(
    api_origin: &str,
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    pairing_id: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let session = require_initiator_pairing_mut(scratch, pairing_id)?;
    let outcome = poll_device_pairing(api_origin, ctx.client.http_mut(), session)?;
    let data = match outcome {
        DevicePairingPollOutcome::Pending { expires_at } => tearleads_engine::json_obj! {
            "status": "pending",
            "pairingId": pairing_id,
            "expiresAt": expires_at,
        },
        DevicePairingPollOutcome::Approved(payload) => tearleads_engine::json_obj! {
            "status": "approved",
            "pairingId": pairing_id,
            "userId": payload.user_id,
            "rootSigningKeyFingerprint": hex_lower(&sha256_bytes(&payload.root_signing_public_key)),
            "rootRecoveryKeyFingerprint": hex_lower(&sha256_bytes(&payload.root_recovery_public_key)),
            "rootSigningPublicKeyBase64": encode_canonical_base64(&payload.root_signing_public_key),
            "rootEncapsulationPublicKeyBase64": encode_canonical_base64(&payload.root_recovery_public_key),
            "headStateHash": payload.head_state_hash,
            "expiresAt": payload.expires_at,
        },
        DevicePairingPollOutcome::Expired => {
            scratch.initiator_pairings.remove(pairing_id);
            tearleads_engine::json_obj! { "status": "expired", "pairingId": pairing_id }
        }
    };
    Ok((data, Vec::new()))
}

#[inline(never)]
fn exec_cancel_pairing<H: EngineHostCallbacks>(
    api_origin: &str,
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    pairing_id: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let session = require_initiator_pairing_mut(scratch, pairing_id)?;
    let cancelled = cancel_device_pairing(api_origin, ctx.client.http_mut(), session)?;
    scratch.initiator_pairings.remove(pairing_id);
    Ok((
        tearleads_engine::json_obj! { "pairingId": pairing_id, "cancelled": cancelled },
        Vec::new(),
    ))
}

#[inline(never)]
fn exec_export_pairing(
    scratch: &mut AuthRuntimeScratch,
    pairing_id: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let session = scratch
        .initiator_pairings
        .get(pairing_id)
        .ok_or_else(|| missing_initiator_pairing(pairing_id))?;
    let handoff = encode_approved_pairing_handoff(session)?;
    scratch.initiator_pairings.remove(pairing_id);
    Ok((
        tearleads_engine::json_obj! {
            "pairingId": pairing_id,
            "pairingSessionHandoff": handoff,
        },
        Vec::new(),
    ))
}

#[inline(never)]
fn exec_finish_pairing<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    pairing_id: &str,
    handoff: Option<&InitiatorPairingSession>,
    two_factor: Option<&crate::auth::commands_remote_auth_parse::OwnedTwoFactorInput>,
    two_factor_device_token: Option<&str>,
    install_session: Option<bool>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    if scratch.initiator_pairings.get(pairing_id).is_none()
        && let Some(imported) = handoff
    {
        scratch
            .initiator_pairings
            .insert(pairing_id.to_owned(), imported.clone());
    }
    let session = require_initiator_pairing_mut(scratch, pairing_id)?;
    let (root_signing_pk_b64, root_encap_pk_b64) = match &session.state {
        InitiatorPairingState::Approved(payload) | InitiatorPairingState::Finishing(payload) => (
            Some(encode_canonical_base64(&payload.root_signing_public_key)),
            Some(encode_canonical_base64(&payload.root_recovery_public_key)),
        ),
        _ => (None, None),
    };
    let auth_opts = build_auth_options(None, None, two_factor, two_factor_device_token);
    // See `AuthRuntimeScratch` doc comment: under WASM tape replay, SQLite writes
    // issued before the final commit POST are persisted when the final HTTP step
    // completes; re-pairing after a mid-POST browser crash is idempotent.
    let finished = finish_device_pairing(
        ctx.storage,
        ctx.client,
        &PureRustBulkCrypto,
        ctx.rng,
        session,
        &auth_opts,
        ctx.now_iso,
    )?;
    scratch.initiator_pairings.remove(pairing_id);
    let root_container_id = scratch.accept_root(
        ctx.storage,
        ctx.client.api_origin(),
        &finished.authenticated,
        ctx.now_iso,
    )?;
    if install_session.unwrap_or(true) {
        scratch.session_transition =
            AuthSessionTransition::install(&finished.authenticated, two_factor_device_token);
    }
    let ws_ticket = finished
        .authenticated
        .session
        .login_ws_ticket
        .as_ref()
        .map(|t| t.ticket.as_str());
    Ok((
        tearleads_engine::json_obj! {
            "pairingId": pairing_id,
            "userId": finished.authenticated.session.user_id,
            "deviceId": finished.enrollment.device_id,
            "token": finished.authenticated.session.token,
            "wsTicket": ws_ticket,
            "organizationId": finished.authenticated.organization_id,
            "rootContainerId": root_container_id,
            "rootSigningPublicKeyBase64": root_signing_pk_b64,
            "rootEncapsulationPublicKeyBase64": root_encap_pk_b64,
            "isRoot": finished.authenticated.is_root,
            "twoFactorDeviceToken": finished.authenticated.two_factor_device_token,
            "chainVersion": finished.chain_version,
            "chainStateHash": finished.chain_state_hash,
            "keyEpochCount": finished.key_epoch_secrets.len(),
            "sessionInstalled": false,
        },
        vec!["runtime", "sync-queues", "system-monitor"],
    ))
}

#[inline(never)]
fn exec_inspect_pairing<H: EngineHostCallbacks>(
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    pairing_token: &str,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let candidate = inspect_device_pairing(ctx.client, &PureRustBulkCrypto, pairing_token)?;
    let descriptor = candidate.descriptor.as_ref().map(|d| {
        tearleads_engine::json_obj! {
            "platform": d.platform.as_str(),
            "os": &d.os,
        }
    });
    let resp = tearleads_engine::json_obj! {
        "pairingId": &candidate.pairing_id,
        "deviceId": &candidate.device_id,
        "commitmentHex": &candidate.commitment_hex,
        "sasCode": &candidate.sas_code,
        "signingKeyFingerprint": hex_lower(&sha256_bytes(&candidate.signing_public_key)),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&candidate.encapsulation_public_key)),
        "descriptor": descriptor,
        "expiresAt": &candidate.expires_at,
    };
    scratch
        .inspected_pairings
        .insert(candidate.pairing_id.clone(), candidate);
    Ok((resp, Vec::new()))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn exec_approve_pairing<H: EngineHostCallbacks>(
    api_origin: &str,
    ctx: &mut AuthExecCtx<'_, '_, '_, '_, H>,
    scratch: &mut AuthRuntimeScratch,
    pairing_id: &str,
    user_id: &str,
    root_signing_public_key: &[u8],
    root_recovery_public_key: &[u8],
    actor: &OwnedDeviceActor,
    label: Option<&str>,
) -> Result<(Value, Vec<&'static str>), SyncError> {
    let candidate = scratch
        .inspected_pairings
        .get(pairing_id)
        .cloned()
        .ok_or_else(|| {
            SyncError::Protocol(format!(
                "no inspected pairing candidate '{pairing_id}'; call inspectDevicePairing first"
            ))
        })?;
    let signer = DeviceChangeSigner::pick(ctx.storage, api_origin, user_id, actor)?;
    let outcome = approve_device_pairing(
        ctx.storage,
        ctx.client,
        &PureRustBulkCrypto,
        ctx.rng,
        user_id,
        root_signing_public_key,
        root_recovery_public_key,
        signer.actor(),
        &candidate,
        label,
        ctx.now_iso,
    )?;
    scratch.inspected_pairings.remove(pairing_id);
    Ok((
        tearleads_engine::json_obj! {
            "pairingId": outcome.pairing_id,
            "deviceId": outcome.device_id,
            "version": outcome.version,
            "stateHash": outcome.state_hash,
            "approvalTag": outcome.approval_tag,
        },
        vec!["runtime", "system-monitor"],
    ))
}
